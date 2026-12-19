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
PROJECTS_URL = "https://cloudresourcemanager.googleapis.com/v1/projects"
COLAB_SERVICE_URL = (
    "https://serviceusage.googleapis.com/v1/projects/{project}"
    "/services/colaboratory.googleapis.com"
)
COLAB_SERVICE_ENABLE_URL = COLAB_SERVICE_URL + ":enable"
QUOTA_PROJECT_PATTERN = re.compile(r"^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
EMAIL_PATTERN = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")

# Windows 没有 POSIX 权限位，chmod 只会切换只读标志；目录/文件私密性改由
# NTFS ACL（用户临时目录本身）保证，这里跳过 mode 校验而不是让流程直接失败。
IS_WINDOWS = os.name == "nt"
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
    same_parent = (
        os.path.normcase(str(resolved.parent)) == os.path.normcase(str(temp_root))
        if IS_WINDOWS
        else resolved.parent == temp_root
    )
    if not same_parent or not resolved.name.startswith(".cli-reauth-"):
        raise ValueError("invalid state directory")
    if path.is_symlink() or not stat.S_ISDIR(info.st_mode):
        raise ValueError("invalid state directory")
    if not IS_WINDOWS and stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("invalid state directory")
    return resolved


def read_running_state(directory):
    path = directory / "running"
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
        raise ValueError("invalid running state")
    if not IS_WINDOWS and stat.S_IMODE(info.st_mode) != 0o600:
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
        _chmod_private(temporary)
        os.replace(temporary, directory / name)
        _chmod_private(directory / name)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def _chmod_private(path):
    try:
        os.chmod(path, 0o600)
    except OSError:
        # Windows 及部分文件系统忽略 chmod，不是致命错误。
        pass


def _ps_environment():
    """Force the C locale so `ps` prints an English date regardless of the shell locale."""
    environment = dict(os.environ)
    environment["LC_ALL"] = "C"
    environment["LANG"] = "C"
    return environment


def process_identity(pid):
    """Return (started_at, executable) for one PID, or ("", "") if unavailable."""
    if IS_WINDOWS:
        # 和 Node 侧的 powershell 查询保持同一格式，取消时才能逐字段比对。
        script = (
            "$p = Get-Process -Id %d -ErrorAction SilentlyContinue; "
            "if ($p) { $p.StartTime.ToUniversalTime().ToString('o') + '|' + $p.Path }" % pid
        )
        output = subprocess.check_output(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
            text=True,
            timeout=20,
        ).strip()
        started_at, separator, executable = output.partition("|")
        if not separator:
            return "", ""
        return started_at.strip(), executable.strip()
    environment = _ps_environment()
    started_at = subprocess.check_output(
        ["/bin/ps", "-p", str(pid), "-o", "lstart="],
        text=True,
        timeout=2,
        env=environment,
    ).strip()
    executable = subprocess.check_output(
        ["/bin/ps", "-p", str(pid), "-o", "comm="],
        text=True,
        timeout=2,
        env=environment,
    ).strip()
    return started_at, executable


def write_helper_identity(directory):
    """Record kernel process identity before any cancellable OAuth work."""
    pid = os.getpid()
    started_at, executable = process_identity(pid)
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
            and (IS_WINDOWS or stat.S_IMODE(current.st_mode) == 0o700)
            and current.st_dev == identity.st_dev
            and current.st_ino == identity.st_ino
            and (directory / "running").is_file()
            and not (directory / "cancel").exists()
        )
    except OSError:
        return False


def safe_detail(value):
    """Keep only an allow-listed status snippet; never response bodies or tokens."""
    text = " ".join(str(value or "").split())
    return text if re.fullmatch(r"HTTP [1-5][0-9]{2}( [A-Z][A-Z0-9_]{0,63})?", text) else ""


def emit_error(directory, code, detail=""):
    payload = {
        "status": "error",
        "error_code": code,
        "completed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    clean_detail = safe_detail(detail)
    if clean_detail:
        payload["detail"] = clean_detail
    try:
        if not (directory / "running").is_file() or (directory / "cancel").exists():
            return
        write_state(directory, "error", payload)
    except Exception:
        pass
    print(f"REAUTH_ERROR={code}", flush=True)


def list_active_projects(session):
    """Best-effort list of ACTIVE project ids the new credential can see."""
    try:
        response = session.get(PROJECTS_URL, timeout=20)
    except Exception:
        return []
    if not response.ok:
        return []
    try:
        payload = response.json()
    except Exception:
        return []
    projects = payload.get("projects") if isinstance(payload, dict) else None
    if not isinstance(projects, list):
        return []
    ids = []
    for item in projects:
        if not isinstance(item, dict):
            continue
        project_id = item.get("projectId")
        if item.get("lifecycleState") != "ACTIVE" or not isinstance(project_id, str):
            continue
        if QUOTA_PROJECT_PATTERN.fullmatch(project_id) and project_id not in ids:
            ids.append(project_id)
    return ids


def colab_probe(session, project_id, colab_url):
    try:
        return session.get(colab_url, headers={"x-goog-user-project": project_id}, timeout=20)
    except Exception:
        return None


def enable_colab_api(session, project_id):
    """One-time enable of colaboratory.googleapis.com on the account's own project."""
    try:
        response = session.post(COLAB_SERVICE_ENABLE_URL.format(project=project_id), json={}, timeout=30)
    except Exception:
        return False
    return bool(getattr(response, "ok", False))


def discover_quota_project(credentials, authorized_session_class, colab_url):
    """Find a project of this very account that can call the Colab API.

    Prints only project ids (already visible in the panel) and never tokens.
    """
    session = authorized_session_class(credentials)
    projects = list_active_projects(session)
    if not projects:
        return ""
    blocked = []
    for project_id in projects:
        response = colab_probe(session, project_id, colab_url)
        if response is not None and getattr(response, "ok", False):
            return project_id
        if getattr(response, "status_code", 0) == 403:
            blocked.append(project_id)
    # No project had the API enabled yet: enable it once on the first candidate
    # (the account owns it, so this is the same one-click step done in the console).
    for project_id in blocked[:1]:
        print(f"DETAIL=colab_api_enable={project_id}", flush=True)
        if not enable_colab_api(session, project_id):
            continue
        for _ in range(6):
            time.sleep(3)
            response = colab_probe(session, project_id, colab_url)
            if response is not None and getattr(response, "ok", False):
                return project_id
    return ""


def validate_new_credential(directory, identity, credentials, quota_project, expected_email):
    """Validate identity and permission before keyring replacement.

    Returns (ok, effective_quota_project). When the requested project cannot be
    used by this credential, the account's own project is discovered instead.
    """
    if not session_is_active(directory, identity):
        return False, quota_project
    try:
        from google.auth.transport.requests import AuthorizedSession
        from official_cli_loopback_login import LoopbackError, validate_credentials
    except Exception:
        emit_error(directory, "REAUTH_VALIDATION_FAILED")
        return False, quota_project

    def attempt(project_id):
        return validate_credentials(
            credentials,
            AuthorizedSession,
            project_id,
            userinfo_url=USERINFO_URL,
            colab_url=COLAB_URL,
        )

    primary_error = None
    email = None
    try:
        email = attempt(quota_project)
    except LoopbackError as exc:
        primary_error = exc
    except Exception:
        emit_error(directory, "REAUTH_VALIDATION_FAILED")
        return False, quota_project

    if email is None:
        if primary_error is None or primary_error.code != "COLAB_PERMISSION_DENIED":
            emit_error(
                directory,
                VALIDATION_ERROR_CODES.get(getattr(primary_error, "code", ""), "REAUTH_VALIDATION_FAILED"),
                getattr(primary_error, "detail", ""),
            )
            return False, quota_project
        try:
            discovered = discover_quota_project(credentials, AuthorizedSession, COLAB_URL)
        except Exception:
            discovered = ""
        if not discovered or discovered == quota_project:
            emit_error(
                directory,
                "REAUTH_COLAB_PERMISSION_DENIED",
                getattr(primary_error, "detail", ""),
            )
            return False, quota_project
        try:
            email = attempt(discovered)
        except LoopbackError as exc:
            emit_error(
                directory,
                VALIDATION_ERROR_CODES.get(exc.code, "REAUTH_VALIDATION_FAILED"),
                getattr(exc, "detail", ""),
            )
            return False, quota_project
        except Exception:
            emit_error(directory, "REAUTH_VALIDATION_FAILED")
            return False, quota_project
        quota_project = discovered
        print(f"DETAIL=quota_project_auto={discovered}", flush=True)

    if expected_email and email != expected_email:
        emit_error(directory, "REAUTH_ACCOUNT_IDENTITY_MISMATCH")
        return False, quota_project
    return session_is_active(directory, identity), quota_project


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

    validated, effective_project = validate_new_credential(
        directory, directory_identity, credentials, quota_project, expected_email
    )
    if not validated:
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
        success_payload = {
            "status": "success",
            "completed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        # Only report a project when it differs from the one the panel asked for,
        # so the panel can store the auto-discovered value on that account.
        if effective_project and effective_project != quota_project:
            success_payload["quota_project_id"] = effective_project
        write_state(directory, "success", success_payload)
    except Exception:
        emit_error(directory, "REAUTH_STATUS_WRITE_FAILED")
        return 1

    print("REAUTH_OK: official CLI credential saved and read back; return to the panel.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
