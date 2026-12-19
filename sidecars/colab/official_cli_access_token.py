#!/usr/bin/env python3
"""Return only a short-lived access token from the official Colab CLI.

The official auth implementation owns refresh tokens and persists any rotation
back to its own keyring. This helper never prints refresh tokens or client secrets.
"""

import argparse
import hmac
import json
import os
import sys
from datetime import timezone

import keyring

SERVICE = "google-colab-cli"
USERNAME = "oauth_token"
LEGACY_PATH = os.path.expanduser("~/.config/colab-cli/token.json")


def main() -> int:
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--force-refresh", action="store_true")
    args = parser.parse_args()

    # Avoid entering an interactive flow just to discover that no login exists.
    value = keyring.get_password(SERVICE, USERNAME)
    if not value and not os.path.exists(LEGACY_PATH):
        return 3

    import colab_cli.auth as auth

    if not hasattr(auth, "_run_remote_flow"):
        # Unknown auth implementation: fail closed rather than risk input()/browser UI.
        return 7

    class InteractiveAuthRequired(Exception):
        pass

    def block_interactive(*_args, **_kwargs):
        raise InteractiveAuthRequired()

    auth._run_remote_flow = block_interactive

    if args.force_refresh:
        # Used only for an explicit 401 recovery path. Do not call get_credentials:
        # it returns an unexpired token without contacting Google, which would
        # retry the same rejected access token forever.
        try:
            from google.oauth2.credentials import Credentials
            from google.auth.transport.requests import Request

            token_json = value
            if not token_json:
                with open(LEGACY_PATH, encoding="utf-8") as handle:
                    token_json = handle.read()
            credentials = Credentials.from_authorized_user_info(
                json.loads(token_json), auth.PUBLIC_SCOPES
            )
            if not getattr(credentials, "refresh_token", None):
                return 9
            credentials.refresh(Request())
        except Exception:
            return 8
        try:
            auth._save_token_to_keyring(credentials.to_json())
            persisted = json.loads(auth._get_token_from_keyring() or "{}")
            expected = json.loads(credentials.to_json())
            for field in ("token", "refresh_token"):
                left = str(persisted.get(field) or "")
                right = str(expected.get(field) or "")
                if not left or not hmac.compare_digest(left, right):
                    return 10
            if hasattr(auth, "_remove_legacy_token"):
                auth._remove_legacy_token()
            session = credentials
        except Exception:
            return 10
    else:
        try:
            session = auth.get_credentials(provider=auth.AuthProvider.OAUTH2)
        except InteractiveAuthRequired:
            return 4
        except Exception:
            return 5

    # Current official CLI returns requests.AuthorizedSession; older shapes may
    # return Credentials directly. Support both without inspecting refresh data.
    credentials = getattr(session, "credentials", session)
    token = getattr(credentials, "token", "") if credentials else ""
    if not token or not token.strip():
        return 6
    expiry_value = getattr(credentials, "expiry", None)
    expiry_ms = 0
    if expiry_value:
        if expiry_value.tzinfo is None:
            expiry_value = expiry_value.replace(tzinfo=timezone.utc)
        expiry_ms = int(expiry_value.timestamp() * 1000)
    scopes = list(getattr(credentials, "scopes", None) or [])
    # Deliberately allow-list output fields. Never serialize credentials.to_json().
    sys.stdout.write(
        json.dumps(
            {"token": token.strip(), "expiry_ms": expiry_ms, "scopes": scopes},
            separators=(",", ":"),
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
