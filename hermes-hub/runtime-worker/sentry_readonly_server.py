#!/usr/bin/env python3
"""Read-only Sentry MCP server for the shared Company Brain runtime.

Only retrieval endpoints are exposed: search issues, read an issue, read its
latest event. Updating, resolving, assigning, or mutating anything is
intentionally unavailable.
"""

from __future__ import annotations

import os
from typing import Any

import httpx
try:
    from mcp.server.fastmcp import FastMCP
except ImportError:  # mcp >= 2.0 (the v0.21 runtime image): FastMCP became MCPServer
    from mcp.server.mcpserver import MCPServer as FastMCP

BASE_URL = "https://sentry.io/api/0"
MAX_PAGE_SIZE = 100

mcp = FastMCP("sentry-readonly")


def _org() -> str:
    value = os.getenv("SENTRY_ORG", "").strip()
    if not value:
        raise RuntimeError("SENTRY_ORG is not configured")
    return value


def _project() -> str:
    value = os.getenv("SENTRY_PROJECT", "").strip()
    if not value:
        raise RuntimeError("SENTRY_PROJECT is not configured")
    return value


def _token() -> str:
    token = os.getenv("SENTRY_AUTH_TOKEN", "").strip()
    if not token:
        raise RuntimeError("SENTRY_AUTH_TOKEN is not configured")
    return token


async def _request(path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    headers = {
        "Authorization": f"Bearer {_token()}",
        "Accept": "application/json",
    }
    async with httpx.AsyncClient(base_url=BASE_URL, headers=headers, timeout=30) as client:
        response = await client.get(path, params=params)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            detail = response.text[:1000]
            raise RuntimeError(f"Sentry API {response.status_code}: {detail}") from exc
        return response.json()


def _limit(value: int) -> int:
    return max(1, min(value, MAX_PAGE_SIZE))


@mcp.tool()
async def sentry_search_issues(query: str, limit: int = 20) -> list[dict[str, Any]]:
    """Search issues in the configured Sentry project (read-only)."""
    return await _request(
        f"/organizations/{_org()}/issues/",
        {
            "query": query,
            "project": _project(),
            "statsPeriod": "14d",
            "limit": _limit(limit),
        },
    )


@mcp.tool()
async def sentry_get_issue(issue_id: str) -> dict[str, Any]:
    """Read one Sentry issue by id (read-only)."""
    return await _request(f"/issues/{issue_id}/")


@mcp.tool()
async def sentry_get_latest_event(issue_id: str) -> dict[str, Any]:
    """Read the latest event of a Sentry issue — the error message, stack frame,
    tags, and release that produced it (read-only)."""
    return await _request(f"/issues/{issue_id}/events/latest/")


@mcp.tool()
async def sentry_list_projects() -> list[dict[str, Any]]:
    """List projects in the Sentry organization (read-only, for orientation)."""
    return await _request(f"/organizations/{_org()}/projects/", {"per_page": 50})


if __name__ == "__main__":
    mcp.run(transport="stdio")
