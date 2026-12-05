#!/usr/bin/env python3
"""Read-only Intercom MCP server for the shared Company Brain runtime.

Only retrieval and search endpoints are exposed. Replying, assigning, tagging,
closing, archiving, and deleting are intentionally unavailable.
"""

from __future__ import annotations

import os
from typing import Any

import httpx
try:
    from mcp.server.fastmcp import FastMCP
except ImportError:  # mcp >= 2.0 (the v0.21 runtime image): FastMCP became MCPServer
    from mcp.server.mcpserver import MCPServer as FastMCP

BASE_URL = "https://api.intercom.io"
INTERCOM_VERSION = "2.14"
MAX_PER_PAGE = 150

mcp = FastMCP("intercom-readonly")


def _token() -> str:
    token = os.getenv("INTERCOM_ACCESS_TOKEN", "").strip()
    if not token:
        raise RuntimeError("INTERCOM_ACCESS_TOKEN is not configured")
    return token


async def _request(
    method: str,
    path: str,
    *,
    json: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if method not in {"GET", "POST"}:
        raise RuntimeError("Read-only Intercom server blocks non-read HTTP methods")
    if method == "POST" and path not in {"/conversations/search", "/contacts/search"}:
        raise RuntimeError("POST is allowed only for Intercom search endpoints")

    headers = {
        "Authorization": f"Bearer {_token()}",
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Intercom-Version": INTERCOM_VERSION,
    }
    async with httpx.AsyncClient(base_url=BASE_URL, headers=headers, timeout=30) as client:
        response = await client.request(method, path, json=json)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            detail = response.text[:1000]
            raise RuntimeError(f"Intercom API {response.status_code}: {detail}") from exc
        return response.json()


def _page_size(per_page: int) -> int:
    return max(1, min(per_page, MAX_PER_PAGE))


@mcp.tool()
async def intercom_get_conversation(conversation_id: str) -> dict[str, Any]:
    """Read one Intercom conversation, including replies."""
    return await _request("GET", f"/conversations/{conversation_id}")


@mcp.tool()
async def intercom_list_conversations(
    per_page: int = 50,
    starting_after: str = "",
) -> dict[str, Any]:
    """List Intercom conversations with cursor pagination."""
    query = f"?per_page={_page_size(per_page)}"
    if starting_after:
        query += f"&starting_after={starting_after}"
    return await _request("GET", f"/conversations{query}")


@mcp.tool()
async def intercom_search_conversations(
    field: str,
    operator: str,
    value: str,
    per_page: int = 50,
    starting_after: str = "",
) -> dict[str, Any]:
    """Search conversations with one Intercom filter."""
    body: dict[str, Any] = {
        "query": {"field": field, "operator": operator, "value": value},
        "pagination": {"per_page": _page_size(per_page)},
    }
    if starting_after:
        body["pagination"]["starting_after"] = starting_after
    return await _request("POST", "/conversations/search", json=body)


@mcp.tool()
async def intercom_get_contact(contact_id: str) -> dict[str, Any]:
    """Read one Intercom contact."""
    return await _request("GET", f"/contacts/{contact_id}")


@mcp.tool()
async def intercom_search_contacts(
    field: str,
    operator: str,
    value: str,
    per_page: int = 50,
    starting_after: str = "",
) -> dict[str, Any]:
    """Search contacts with one Intercom filter."""
    body: dict[str, Any] = {
        "query": {"field": field, "operator": operator, "value": value},
        "pagination": {"per_page": _page_size(per_page)},
    }
    if starting_after:
        body["pagination"]["starting_after"] = starting_after
    return await _request("POST", "/contacts/search", json=body)


@mcp.tool()
async def intercom_list_contact_notes(contact_id: str) -> dict[str, Any]:
    """Read notes attached to an Intercom contact."""
    return await _request("GET", f"/contacts/{contact_id}/notes")


@mcp.tool()
async def intercom_get_company(company_id: str) -> dict[str, Any]:
    """Read one Intercom company."""
    return await _request("GET", f"/companies/{company_id}")


@mcp.tool()
async def intercom_get_ticket(ticket_id: str) -> dict[str, Any]:
    """Read one Intercom ticket."""
    return await _request("GET", f"/tickets/{ticket_id}")


if __name__ == "__main__":
    mcp.run(transport="stdio")
