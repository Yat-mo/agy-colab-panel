#!/usr/bin/env python3
"""One-command loopback OAuth login for the official google-colab-cli keyring.

Output protocol is intentionally allow-listed: AUTH_URL, STATUS and static ERROR
codes only. Credentials, authorization codes, response bodies and tracebacks are
never printed. The Node wrapper opens AUTH_URL and runs the panel import after
STATUS=ok.
"""

import argparse
import importlib.resources
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlparse


# Only these Google reason codes may leave the helper as a diagnostic detail.
COLAB_DETAIL_REASONS = frozenset({
    "SERVICE_DISABLED",
    "PERMISSION_DENIED",
    "USER_PROJECT_DENIED",
    "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
    "QUOTA_EXCEEDED",
    "RATE_LIMIT_EXCEEDED",
    "FAILED_PRECONDITION",
    "INVALID_ARGUMENT",
    "UNAUTHENTICATED",
    "FORBIDDEN",
    "ABUSED",
    "UNAVAILABLE",
    "INTERNAL",
})


class LoopbackError(Exception):
    def __init__(self, code, detail=""):
        self.code = code
        self.detail = detail
        super().__init__(code)


def emit_error(code):
    print(f"ERROR={code}", flush=True)


def validate_endpoint(url):
    parsed = urlparse(url)
    if parsed.scheme == "https" and parsed.hostname:
        return
    test_mode = os.environ.get("ALMA_ALLOW_INSECURE_OAUTH_TEST") == "1"
    if test_mode and parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost", "::1"}:
        return
    raise LoopbackError("LOOPBACK_CONFIG_INVALID")


def validation_endpoint(env_name, default_url):
    override = os.environ.get(env_name)
    if override is None:
        return default_url
    parsed = urlparse(override)
    test_mode = os.environ.get("ALMA_ALLOW_INSECURE_OAUTH_TEST") == "1"
    if not test_mode or parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise LoopbackError("LOOPBACK_CONFIG_INVALID")
    return override


def quota_project_from_env():
    value = os.environ.get("COLAB_QUOTA_PROJECT", "").strip()
    if not value:
        raise LoopbackError("QUOTA_PROJECT_REQUIRED")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", value):
        raise LoopbackError("QUOTA_PROJECT_INVALID")
    return value


def load_client_config(config_path=None):
    try:
        if config_path:
            path = Path(config_path).expanduser()
            if not path.is_file():
                raise LoopbackError("LOOPBACK_CONFIG_INVALID")
            config = json.loads(path.read_text())
        else:
            path = Path.home() / ".colab-cli-oauth-config.json"
            if path.is_file():
                config = json.loads(path.read_text())
            else:
                resource = importlib.resources.files("colab_cli").joinpath("oauth_config.json")
                if not resource.is_file():
                    raise LoopbackError("LOOPBACK_CONFIG_INVALID")
                config = json.loads(resource.read_text())
        client = config.get("installed") or config.get("web")
        if not isinstance(client, dict):
            raise LoopbackError("LOOPBACK_CONFIG_INVALID")
        for field in ("client_id", "client_secret", "auth_uri", "token_uri"):
            if not isinstance(client.get(field), str) or not client[field].strip():
                raise LoopbackError("LOOPBACK_CONFIG_INVALID")
        validate_endpoint(client["auth_uri"])
        validate_endpoint(client["token_uri"])
        return config
    except LoopbackError:
        raise
    except Exception as exc:
        raise LoopbackError("LOOPBACK_CONFIG_INVALID") from exc


def colab_error_reason(response):
    try:
        payload = response.json()
    except Exception:
        return ""
    error = payload.get("error") if isinstance(payload, dict) else None
    if not isinstance(error, dict):
        return ""
    candidates = []
    for field in ("details", "errors"):
        items = error.get(field)
        if isinstance(items, list):
            candidates.extend(item.get("reason") for item in items if isinstance(item, dict))
    candidates.append(error.get("status"))
    for value in candidates:
        if isinstance(value, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", value):
            return value
    return ""


def validate_credentials(
    credentials,
    authorized_session_class,
    quota_project,
    *,
    userinfo_url=None,
    colab_url=None,
):
    granted_scopes = getattr(credentials, "granted_scopes", None)
    scopes = set(granted_scopes) if granted_scopes is not None else set(getattr(credentials, "scopes", None) or [])
    required = {
        "https://www.googleapis.com/auth/colaboratory",
        "https://www.googleapis.com/auth/userinfo.email",
    }
    if not required.issubset(scopes):
        raise LoopbackError("MISSING_REQUIRED_SCOPE")
    if not getattr(credentials, "refresh_token", None):
        raise LoopbackError("NO_REFRESH_TOKEN")

    userinfo_url = userinfo_url or validation_endpoint(
        "COLAB_LOOPBACK_USERINFO_URL",
        "https://openidconnect.googleapis.com/v1/userinfo",
    )
    colab_url = colab_url or validation_endpoint(
        "COLAB_LOOPBACK_COLAB_URL",
        "https://colaboratory.googleapis.com/v1beta/subscription",
    )
    session = authorized_session_class(credentials)

    try:
        response = session.get(userinfo_url, timeout=20)
    except Exception as exc:
        raise LoopbackError("USERINFO_FAILED") from exc
    if not response.ok:
        raise LoopbackError("USERINFO_FAILED")
    try:
        identity = response.json()
    except Exception as exc:
        raise LoopbackError("USERINFO_FAILED") from exc
    email = identity.get("email") if isinstance(identity, dict) else None
    if not isinstance(identity, dict) or identity.get("email_verified") is not True or not isinstance(email, str) or not email.strip():
        raise LoopbackError("USERINFO_FAILED")

    try:
        response = session.get(
            colab_url,
            headers={"x-goog-user-project": quota_project},
            timeout=20,
        )
    except Exception as exc:
        raise LoopbackError("COLAB_PERMISSION_DENIED") from exc
    if not response.ok:
        print(f"DETAIL=colab_http_status={response.status_code}", flush=True)
        reason = colab_error_reason(response)
        if reason in COLAB_DETAIL_REASONS:
            print(f"DETAIL=colab_error_reason={reason}", flush=True)
        detail = f"HTTP {response.status_code}"
        if reason in COLAB_DETAIL_REASONS:
            detail = f"{detail} {reason}"
        raise LoopbackError("COLAB_PERMISSION_DENIED", detail)
    try:
        payload = response.json()
    except Exception as exc:
        raise LoopbackError("COLAB_PERMISSION_DENIED") from exc
    if not isinstance(payload, dict):
        raise LoopbackError("COLAB_PERMISSION_DENIED")
    return email.strip().lower()


def map_flow_error(error):
    name = type(error).__name__
    lowered_name = name.lower()
    text = str(error).lower()
    if lowered_name == "wsgitimeouterror":
        return "LOOPBACK_TIMEOUT"
    if "scopechange" in lowered_name or "scope has changed" in text:
        return "MISSING_REQUIRED_SCOPE"
    if "mismatchingstate" in lowered_name or ("state" in text and "match" in text):
        return "LOOPBACK_STATE_MISMATCH"
    if "access_denied" in text or "user denied" in text or "authorization canceled" in text:
        return "LOOPBACK_CANCELLED"
    return "LOOPBACK_FAILED"


def main():
    # Third-party OAuth/WSGI debug logs can contain callback queries or token
    # bodies. Keep them out of terminals and logs; static stdout errors remain.
    sys.stderr = open(os.devnull, "w")
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--config", default=None)
    parser.add_argument("--timeout", type=int, default=300)
    args = parser.parse_args()
    if args.timeout < 5 or args.timeout > 3600:
        emit_error("INVALID_ARGUMENTS")
        return 1

    try:
        from google.auth.transport.requests import AuthorizedSession
        from google_auth_oauthlib.flow import InstalledAppFlow
        from colab_cli.auth import PUBLIC_SCOPES, _save_token_to_keyring
    except Exception:
        emit_error("LOOPBACK_UNSUPPORTED_CLI")
        return 1

    try:
        quota_project = quota_project_from_env()
        config = load_client_config(args.config)
        flow = InstalledAppFlow.from_client_config(config, PUBLIC_SCOPES)
        credentials = flow.run_local_server(
            host="127.0.0.1",
            bind_addr="127.0.0.1",
            port=0,
            authorization_prompt_message="AUTH_URL={url}",
            success_message="Login complete. You can close this window and return to the terminal.",
            open_browser=False,
            redirect_uri_trailing_slash=False,
            timeout_seconds=args.timeout,
            access_type="offline",
            prompt="consent",
            include_granted_scopes="true",
            code_challenge_method="S256",
        )
        validate_credentials(credentials, AuthorizedSession, quota_project)
        token_json = credentials.to_json()
        payload = json.loads(token_json)
        if not payload.get("refresh_token"):
            raise LoopbackError("NO_REFRESH_TOKEN")
        try:
            _save_token_to_keyring(token_json)
        except Exception as exc:
            raise LoopbackError("KEYRING_WRITE_FAILED") from exc
        print("STATUS=ok", flush=True)
        return 0
    except LoopbackError as error:
        emit_error(error.code)
        return 1
    except Exception as error:
        emit_error(map_flow_error(error))
        return 1


if __name__ == "__main__":
    sys.exit(main())
