#!/usr/bin/env python3
"""Return only a short-lived access token from the official Colab CLI.

The official auth implementation owns refresh tokens and persists any rotation
back to its own keyring. This helper never prints refresh tokens or client secrets.
"""

import json
import os
import sys
from datetime import timezone

import keyring

SERVICE = "google-colab-cli"
USERNAME = "oauth_token"
LEGACY_PATH = os.path.expanduser("~/.config/colab-cli/token.json")


def main() -> int:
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
