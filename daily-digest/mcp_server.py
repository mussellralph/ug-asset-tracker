"""Read-only Streamable HTTP MCP service for the daily operations report."""
import os
from datetime import datetime
import subprocess
import time
from urllib.parse import urlsplit

import anyio
import httpx
from mcp.server.auth.provider import AccessToken
from mcp.server.auth.settings import AuthSettings
from mcp.server.fastmcp import FastMCP
from pydantic import AnyHttpUrl

from report import ZONE, bounds, read_snapshot, render

SCOPE = "ugtracker.report.read"


def https_setting(name):
    value = os.environ[name]
    url = urlsplit(value)
    if url.scheme != "https" or not url.hostname or url.username or url.query or url.fragment:
        raise ValueError(f"{name} must be an HTTPS URL without credentials, query, or fragment")
    return value


class ReportTokenVerifier:
    def __init__(self, issuer, resource, endpoint, client_id, secret, allowed_client, subject):
        self.issuer = issuer
        self.resource = resource
        self.endpoint = endpoint
        self.auth = (client_id, secret)
        self.allowed_client = allowed_client
        self.subject = subject

    async def verify_token(self, token):
        try:
            async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
                response = await client.post(self.endpoint, auth=self.auth, data={
                    "token": token, "token_type_hint": "access_token",
                })
                response.raise_for_status()
                claims = response.json()
        except (httpx.HTTPError, ValueError):
            return None
        if not isinstance(claims, dict):
            return None
        audience = claims.get("aud")
        scope = claims.get("scope")
        expires = claims.get("exp")
        if (
            claims.get("active") is not True
            or claims.get("iss") != self.issuer
            or not (audience == self.resource or isinstance(audience, list) and self.resource in audience)
            or claims.get("client_id") != self.allowed_client
            or claims.get("sub") != self.subject
            or type(expires) is not int or expires <= time.time()
            or not isinstance(scope, str) or SCOPE not in scope.split()
        ):
            return None
        return AccessToken(token=token, client_id=self.allowed_client, scopes=[SCOPE],
                           expires_at=expires, resource=self.resource)


def daily_report(now):
    start, cutoff = bounds(now.astimezone(ZONE).date())
    if now < cutoff:
        return "Today's UG Tracker report is available from 17:00 SAST."
    try:
        snapshot = read_snapshot(start, cutoff)
    except (subprocess.SubprocessError, OSError, ValueError):
        snapshot = None
    return render(snapshot, start, cutoff)


def build_server():
    issuer = https_setting("UG_MCP_ISSUER")
    resource = https_setting("UG_MCP_RESOURCE")
    verifier = ReportTokenVerifier(
        issuer, resource, https_setting("UG_MCP_INTROSPECTION_URL"),
        os.environ["UG_MCP_INTROSPECTION_CLIENT"], os.environ["UG_MCP_INTROSPECTION_SECRET"],
        os.environ["UG_MCP_ALLOWED_CLIENT"], os.environ["UG_MCP_ALLOWED_SUBJECT"],
    )
    server = FastMCP(
        "UG Tracker Reports", host=os.environ.get("UG_MCP_BIND_HOST", "127.0.0.1"), port=8765,
        stateless_http=True, json_response=True, token_verifier=verifier,
        auth=AuthSettings(issuer_url=AnyHttpUrl(issuer), resource_server_url=AnyHttpUrl(resource),
                          required_scopes=[SCOPE]),
    )

    @server.tool()
    async def get_daily_operations_report() -> str:
        """Read today's fleet and tools report after 17:00 Africa/Johannesburg."""
        return await anyio.to_thread.run_sync(daily_report, datetime.now(ZONE))

    return server


if __name__ == "__main__":
    build_server().run(transport="streamable-http")

