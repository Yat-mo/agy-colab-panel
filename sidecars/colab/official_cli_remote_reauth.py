#!/usr/bin/env python3
"""Run the official google-colab-cli remote OAuth flow in this Terminal.

The authorization code is entered only into the official flow's own Terminal
prompt. This helper never starts an HTTP server and never prints or persists a
code, credential, or token. New credentials are validated for the expected
account before they replace the official keyring item, and the saved item is
read back before success is reported. Only allow-listed status files are written.
"""

import argparse
import hmac
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time

USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo"
COLAB_URL = "https://colaboratory.googleapis.com/v1beta/subscription"
QUOTA_PROJECT_PATTERN = re.compile(r"^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
EMAIL_PATTERN = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
VALIDATION_ERROR_CODES = {
    "MISSING_REQUIRED_SCOPE": "REAUTH_MISSING_REQUIRED_SCOPE",
    "NO_REFRESH_TOKEN": "REAUTH_NO_REFRESH_TOKEN",
    "USERINFO_FAILED": "REAUTH_USERINFO_FAILED",
    "COLAB_PERMISSION_DENIED": "REAUTH_COLAB_PERMISSION_DENIED",
}


def private_directory(path_value):
    path = Path(path_value).expanduser()
    try:
        resolved = path.resolve(strict=True)
        temp_root = Path(tempfile.gettempdir()).resolve(strict=True)
        info = path.lstat()
    except (OSError, RuntimeError) as exc:
        raise ValueError("invalid state directory") from exc
    if resolved.parent != temp_root or not resolved.name.startswith(".cli-reauth-"):
        raise ValueError("invalid state directory")
    if path.is_symlink() or not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("invalid state directory")
    return resolved


def read_running_state(directory):
    path = directory / "running"
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 4096:
        raise ValueError("invalid running state")
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or set(value) != {"status", "created_at", "account_id"}:
        raise ValueError("invalid running state")
    if value.get("status") != "running" or not isinstance(value.get("created_at"), str):
        raise ValueError("invalid running state")
    account_id = value.get("account_id")
    if not isinstance(account_id, str):
        raise ValueError("invalid running state")
    if account_id == "*":
        # New-account flow: identity is established by the subsequent verified
        # userinfo import, not by a pre-existing panel account.
        return ""
    expected_email = account_id.strip().lower()
    if expected_email != account_id or not EMAIL_PATTERN.fullmatch(expected_email):
        raise ValueError("invalid running state")
    return expected_email


def write_state(directory, name, value):
    """Atomically write a non-credential status file with mode 0600."""
    temporary = directory / f".{name}.{os.getpid()}.tmp"
    payload = json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, directory / name)
        os.chmod(directory / name, 0o600)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def write_helper_identity(directory):
    """Record kernel process identity before any cancellable OAuth work."""
    pid = os.getpid()
    started_at = subprocess.check_output(
        ["/bin/ps", "-p", str(pid), "-o", "lstart="],
        text=True,
        timeout=2,
    ).strip()
    executable = subprocess.check_output(
        ["/bin/ps", "-p", str(pid), "-o", "comm="],
        text=True,
        timeout=2,
    ).strip()
    if not started_at or not executable:
        raise ValueError("process identity unavailable")
    write_state(directory, "helper.pid", {
        "pid": pid,
        "started_at": " ".join(started_at.split()),
        "executable": executable,
    })


def session_is_active(directory, identity):
    """Return false after panel cleanup/cancellation, even if the dir was replaced."""
    try:
        current = directory.lstat()
        return (
            stat.S_ISDIR(current.st_mode)
            and stat.S_IMODE(current.st_mode) == 0o700
            and current.st_dev == identity.st_dev
            and current.st_ino == identity.st_ino
            and (directory / "running").is_file()
            and not (directory / "cancel").exists()
        )
    except OSError:
        return False


def emit_error(directory, code):
    try:
        if not (directory / "running").is_file() or (directory / "cancel").exists():
            return
        write_state(directory, "error", {
            "status": "error",
            "error_code": code,
            "completed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        })
    except Exception:
        pass
    print(f"REAUTH_ERROR={code}", flush=True)


def validate_new_credential(directory, identity, credentials, quota_project, expected_email):
    """Validate identity and permission before keyring replacement."""
    if not session_is_active(directory, identity):
        return False
    try:
        from google.auth.transport.requests import AuthorizedSession
        from official_cli_loopback_login import LoopbackError, validate_credentials
    except Exception:
        emit_error(directory, "REAUTH_VALIDATION_FAILED")
        return False
    try:
        validated_email = validate_credentials(
            credentials,
            AuthorizedSession,
            quota_project,
            userinfo_url=USERINFO_URL,
            colab_url=COLAB_URL,
        )
        if expected_email and validated_email != expected_email:
            emit_error(directory, "REAUTH_ACCOUNT_IDENTITY_MISMATCH")
            return False
    except LoopbackError as exc:
        emit_error(directory, VALIDATION_ERROR_CODES.get(exc.code, "REAUTH_VALIDATION_FAILED"))
        return False
    except Exception:
        emit_error(directory, "REAUTH_VALIDATION_FAILED")
        return False
    return session_is_active(directory, identity)


def keyring_matches(auth, credentials):
    """Read back and compare without printing or logging credential material."""
    try:
        raw = auth._get_token_from_keyring()
        if not raw:
            return False
        persisted = json.loads(raw)
        expected = json.loads(credentials.to_json())
        if not isinstance(persisted, dict) or not isinstance(expected, dict):
            return False
        for field in ("token", "refresh_token", "client_id", "client_secret"):
            if field not in expected:
                continue
            left = str(persisted.get(field) or "")
            right = str(expected.get(field) or "")
            if not left or not hmac.compare_digest(left, right):
                return False
        if "scopes" in expected and "scopes" in persisted:
            if set(persisted.get("scopes") or []) != set(expected.get("scopes") or []):
                return False
        return True
    except Exception:
        return False


def main():
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--quota-project", required=True)
    args = parser.parse_args()

    try:
        directory = private_directory(args.state_dir)
        directory_identity = directory.lstat()
        expected_email = read_running_state(directory)
    except Exception:
        print("REAUTH_ERROR=REAUTH_STATUS_WRITE_FAILED", flush=True)
        return 1

    quota_project = args.quota_project.strip()
    if not QUOTA_PROJECT_PATTERN.fullmatch(quota_project):
        emit_error(directory, "REAUTH_CONFIG_INVALID")
        return 1

    try:
        # Kernel identity is written before the cancel check. AppleScript waits
        # for this file, so cancellation never guesses from command substrings.
        write_helper_identity(directory)
    except Exception:
        emit_error(directory, "REAUTH_STATUS_WRITE_FAILED")
        return 1
    if (directory / "cancel").exists():
        return 130

    try:
        import colab_cli.auth as auth
        from official_cli_loopback_login import LoopbackError, load_client_config
    except Exception:
        emit_error(directory, "REAUTH_UNSUPPORTED_CLI")
        return 1
    try:
        config = load_client_config()
    except LoopbackError:
        emit_error(directory, "REAUTH_CONFIG_INVALID")
        return 1
    except Exception:
        emit_error(directory, "REAUTH_CONFIG_INVALID")
        return 1

    print("Official google-colab-cli remote authorization. Enter the code only in this Terminal.", flush=True)
    try:
        # This private official API owns the browser URL, remote code prompt,
        # code exchange, and credential construction. Do not replace it with a
        # panel callback or an HTTP credential/import endpoint.
        credentials = auth._run_remote_flow(config)
    except (KeyboardInterrupt, EOFError):
        emit_error(directory, "REAUTH_CANCELLED")
        return 130
    except Exception:
        emit_error(directory, "REAUTH_FAILED")
        return 1

    if not validate_new_credential(
        directory, directory_identity, credentials, quota_project, expected_email
    ):
        return 130 if not session_is_active(directory, directory_identity) else 1

    try:
        # Cancellation and an external keyring write cannot form one atomic
        # transaction. Check around the save and never import a cancelled session.
        if not session_is_active(directory, directory_identity):
            return 130
        auth._save_token_to_keyring(credentials.to_json())
        if not keyring_matches(auth, credentials):
            emit_error(directory, "REAUTH_KEYRING_WRITE_FAILED")
            return 1
        if not session_is_active(directory, directory_identity):
            return 130
        if not keyring_matches(auth, credentials):
            emit_error(directory, "REAUTH_KEYRING_WRITE_FAILED")
            return 1
    except Exception:
        emit_error(directory, "REAUTH_KEYRING_WRITE_FAILED")
        return 1

    try:
        if not session_is_active(directory, directory_identity):
            return 130
        write_state(directory, "success", {
            "status": "success",
            "completed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        })
    except Exception:
        emit_error(directory, "REAUTH_STATUS_WRITE_FAILED")
        return 1

    print("REAUTH_OK: official CLI credential saved and read back; return to the panel.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
