#!/usr/bin/env python3
"""Read-only GitHub MCP server for the shared Company Brain runtime.

Only retrieval endpoints are exposed: search issues, list issues, read files,
list directories, search code. Creating, commenting, merging, or mutating
anything is intentionally unavailable.
"""

from __future__ import annotations

import os
from typing import Any

import httpx
try:
    from mcp.server.fastmcp import FastMCP
except ImportError:  # mcp >= 2.0 (the v0.21 runtime image): FastMCP became MCPServer
    from mcp.server.mcpserver import MCPServer as FastMCP

BASE_URL = "https://api.github.com"
MAX_PAGE_SIZE = 50

mcp = FastMCP("github-readonly")


def _token() -> str:
    token = os.getenv("GITHUB_TOKEN", "").strip()
    if not token:
        raise RuntimeError("GITHUB_TOKEN is not configured")
    return token


def _headers(raw: bool = False) -> dict[str, str]:
    headers: dict[str, str] = {
        "Accept": "application/vnd.github.raw+json" if raw else "application/vnd.github+json",
        "Authorization": f"Bearer {_token()}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    return headers


async def _request(path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    async with httpx.AsyncClient(base_url=BASE_URL, headers=_headers(), timeout=30) as client:
        response = await client.get(path, params=params)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            detail = response.text[:1000]
            raise RuntimeError(f"GitHub API {response.status_code}: {detail}") from exc
        return response.json()


async def _request_raw(path: str, params: dict[str, Any] | None = None) -> str:
    async with httpx.AsyncClient(base_url=BASE_URL, headers=_headers(raw=True), timeout=30) as client:
        response = await client.get(path, params=params)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            detail = response.text[:1000]
            raise RuntimeError(f"GitHub API {response.status_code}: {detail}") from exc
        return response.text


def _limit(value: int) -> int:
    return max(1, min(value, MAX_PAGE_SIZE))


@mcp.tool()
async def github_search_issues(query: str, repo: str, limit: int = 10) -> list[dict[str, Any]]:
    """Search issues and pull requests in one repository (read-only)."""
    data = await _request("/search/issues", {"q": f"repo:{repo} {query}", "per_page": _limit(limit)})
    return data.get("items", [])


@mcp.tool()
async def github_list_issues(repo: str, state: str = "open", limit: int = 20) -> list[dict[str, Any]]:
    """List issues in one repository by state (read-only)."""
    return await _request(f"/repos/{repo}/issues", {"state": state, "per_page": _limit(limit)})


@mcp.tool()
async def github_list_dir(owner: str, repo: str, path: str = "") -> list[dict[str, Any]]:
    """List a directory in a repository (read-only)."""
    return await _request(f"/repos/{owner}/{repo}/contents/{path}")


@mcp.tool()
async def github_get_file(owner: str, repo: str, path: str, ref: str = "") -> str:
    """Read one file from a repository as plain text (read-only)."""
    return await _request_raw(f"/repos/{owner}/{repo}/contents/{path}", {"ref": ref} if ref else None)


@mcp.tool()
async def github_search_code(query: str, limit: int = 10) -> list[dict[str, Any]]:
    """Search code across repositories the token can read (read-only)."""
    data = await _request("/search/code", {"q": query, "per_page": _limit(limit)})
    return data.get("items", [])


if __name__ == "__main__":
    mcp.run(transport="stdio")
