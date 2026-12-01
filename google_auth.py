"""Exchange a Google authorization code for a verified OpenID Connect subject."""

import base64
from dataclasses import dataclass, field
from functools import partial
import hashlib
import hmac
import os
import re
from urllib.parse import urlencode, urlsplit


GOOGLE_CALLBACK_PATH = "/api/auth/google/callback"
_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
_NETWORK_TIMEOUT = (3, 5)
_GOOGLE_SUBJECT = re.compile(r"[\x21-\x7e]{1,255}")


class GoogleOAuthError(ValueError):
    """Configuration or sign-in failed, with a message safe to display."""


def _validate_redirect_uri(uri):
    try:
        parts = urlsplit(uri)
        secure_origin = parts.scheme == "https" or (
            parts.scheme == "http" and parts.hostname in {"127.0.0.1", "localhost", "::1"}
        )
        if (secure_origin and parts.hostname and parts.port != 0 and parts.path == GOOGLE_CALLBACK_PATH and
                parts.username is None and parts.password is None and
                not any(ord(char) <= 32 or ord(char) == 127 or char in "?#\\" for char in uri)):
            return
    except ValueError:
        pass
    raise GoogleOAuthError(
        f"SUMSHIFT_GOOGLE_REDIRECT_URI must end in {GOOGLE_CALLBACK_PATH} and use HTTPS or loopback HTTP."
    )


def _google_libraries():
    try:
        import requests
        from google.auth.exceptions import GoogleAuthError
        from google.auth.transport.requests import Request
        from google.oauth2.id_token import verify_oauth2_token
    except ImportError:
        raise GoogleOAuthError('Google sign-in requires python -m pip install "google-auth[requests]".') from None
    return requests, GoogleAuthError, Request, verify_oauth2_token


@dataclass(frozen=True)
class GoogleOAuth:
    client_id: str
    client_secret: str = field(repr=False)
    redirect_uri: str

    @classmethod
    def from_environment(cls, port):
        client_id = os.environ.get("SUMSHIFT_GOOGLE_CLIENT_ID", "").strip()
        client_secret = os.environ.get("SUMSHIFT_GOOGLE_CLIENT_SECRET", "").strip()
        redirect_uri = os.environ.get("SUMSHIFT_GOOGLE_REDIRECT_URI", "").strip()
        if not (client_id or client_secret or redirect_uri):
            return None
        if not client_id or not client_secret:
            raise GoogleOAuthError("Set both SUMSHIFT_GOOGLE_CLIENT_ID and SUMSHIFT_GOOGLE_CLIENT_SECRET.")
        redirect_uri = redirect_uri or f"http://127.0.0.1:{port}{GOOGLE_CALLBACK_PATH}"
        _validate_redirect_uri(redirect_uri)
        _google_libraries()
        return cls(client_id, client_secret, redirect_uri)

    def authorization_url(self, state, nonce, verifier):
        # Google receives only the S256 challenge. The server holds the original
        # verifier until the one-time code is exchanged.
        digest = hashlib.sha256(verifier.encode("ascii")).digest()
        challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
        parameters = {
            "client_id": self.client_id,
            "redirect_uri": self.redirect_uri,
            "response_type": "code",
            "scope": "openid",
            "state": state,
            "nonce": nonce,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        return f"{_AUTHORIZATION_ENDPOINT}?{urlencode(parameters)}"

    def exchange(self, code, nonce, verifier):
        if not code or not isinstance(nonce, str) or not nonce or not nonce.isascii():
            raise GoogleOAuthError("Google returned an invalid sign-in response.")
        requests, GoogleAuthError, Request, verify_oauth2_token = _google_libraries()
        try:
            with requests.Session() as session:
                response = session.post(
                    _TOKEN_ENDPOINT,
                    data={
                        "code": code,
                        "client_id": self.client_id,
                        "client_secret": self.client_secret,
                        "redirect_uri": self.redirect_uri,
                        "grant_type": "authorization_code",
                        "code_verifier": verifier,
                    },
                    timeout=_NETWORK_TIMEOUT,
                    allow_redirects=False,
                )
                if response.status_code != 200:
                    raise GoogleOAuthError("Google did not accept this sign-in attempt.")
                payload = response.json()
                token = payload.get("id_token") if isinstance(payload, dict) else None
                if not isinstance(token, str) or not token:
                    raise GoogleOAuthError("Google did not return an identity token.")

                # The SDK checks Google's signature, the issuer, audience and
                # token lifetime using Google's public signing certificates.
                request = partial(Request(session=session), timeout=_NETWORK_TIMEOUT, allow_redirects=False)
                claims = verify_oauth2_token(token, request, audience=self.client_id)
        except GoogleOAuthError:
            raise
        except (requests.RequestException, GoogleAuthError, ValueError):
            raise GoogleOAuthError("Google sign-in could not be verified. Try again.") from None

        returned_nonce = claims.get("nonce")
        subject = claims.get("sub")
        if (not isinstance(returned_nonce, str) or not returned_nonce.isascii() or
                not hmac.compare_digest(returned_nonce, nonce) or
                claims.get("azp", self.client_id) != self.client_id or
                not isinstance(subject, str) or not _GOOGLE_SUBJECT.fullmatch(subject)):
            raise GoogleOAuthError("Google returned an invalid identity for this sign-in attempt.")
        return subject
