"""
Hardening tests for MCPShield policy decisions, rule ID exposure,
argument-bound single-use approval redemption, fail-closed policy parsing,
authentication on approvals list, and built-in SQL guards.
"""

from datetime import datetime, timedelta
import uuid
import pytest
from httpx import AsyncClient, ASGITransport
from sqlalchemy import select

from apps.api.database import AsyncSessionLocal
from apps.api.main import app
from apps.api.models import Workspace, MCPServer, Policy, ApprovalRequest


@pytest.mark.asyncio
async def test_approvals_list_requires_authentication():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.get("/api/v1/approvals")
        assert resp.status_code == 401


@pytest.mark.asyncio
async def test_deny_and_approval_lifecycle_with_rule_id_and_binding():
    ws_slug = f"ws-{uuid.uuid4().hex[:8]}"
    async with AsyncSessionLocal() as db:
        # Ensure we have an existing workspace org or create a clean isolated workspace
        res = await db.execute(select(Workspace).limit(1))
        base_ws = res.scalars().first()
        ws = Workspace(
            organization_id=base_ws.organization_id,
            name="Hardening Test WS",
            slug=ws_slug,
            default_policy_mode="deny",
            fail_behavior="fail_closed",
        )
        db.add(ws)
        await db.flush()

        srv = MCPServer(
            workspace_id=ws.id,
            name="Cloud Cache",
            slug="cloud-cache",
            endpoint_url="http://127.0.0.1:8001",
            transport="http_post",
        )
        db.add(srv)

        pol = Policy(
            workspace_id=ws.id,
            name="cache-guard-policy",
            enabled=True,
            priority=10,
            definition_json={},
            definition_yaml="""
name: cache-guard-policy
subject:
  agent: "*"
resource:
  server: cloud-cache
  tool: "*"
rules:
  - id: deny-destructive-flush
    description: Block cache flush operations
    when:
      tool: cloud_cache.flush_all
    action: deny
    priority: 5
  - id: approve-quota-check
    description: Require approval for quota check
    when:
      tool: cloud_cache.get_quota
    action: require_approval
    priority: 10
""",
        )
        db.add(pol)
        await db.commit()

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Invalid non-object arguments must be rejected with -32602 (cannot bypass policy)
        bad_args = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={
                "jsonrpc": "2.0",
                "id": "bad-1",
                "method": "tools/call",
                "params": {"name": "cloud_cache.flush_all", "arguments": ["not", "an", "object"]},
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert bad_args.status_code == 400
        assert bad_args.json()["error"]["code"] == -32602

        # 2. Denied call exposes decision & rule_id and does not execute
        denied = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={
                "jsonrpc": "2.0",
                "id": "deny-1",
                "method": "tools/call",
                "params": {"name": "cloud_cache.flush_all", "arguments": {}},
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert denied.status_code == 403
        deny_data = denied.json()["error"]["data"]
        assert deny_data["decision"] == "deny"
        assert deny_data["rule_id"] == "deny-destructive-flush"
        assert deny_data["policy"] == "cache-guard-policy"

        # 3. Approval-required call returns 202 with decision, rule_id, approval_id, binding_hash
        pending = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={
                "jsonrpc": "2.0",
                "id": "appr-1",
                "method": "tools/call",
                "params": {"name": "cloud_cache.get_quota", "arguments": {"scope": "prod"}},
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert pending.status_code == 202
        res_body = pending.json()["result"]
        assert res_body["status"] == "APPROVAL_REQUIRED"
        assert res_body["decision"] == "require_approval"
        assert res_body["rule_id"] == "approve-quota-check"
        appr_id = res_body["approval_id"]
        appr_token = res_body["approval_token"]
        assert appr_id and appr_token and res_body["binding_hash"]

        # 4. Redeeming while still pending is rejected
        still_pending = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={
                "jsonrpc": "2.0",
                "id": "appr-2",
                "method": "tools/call",
                "params": {
                    "name": "cloud_cache.get_quota",
                    "arguments": {"scope": "prod"},
                    "_meta": {"approval_id": appr_id, "approval_token": appr_token},
                },
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert still_pending.status_code == 403
        assert still_pending.json()["error"]["data"]["decision"] == "deny"

        # Mark approval as approved (simulating human reviewer decision)
        async with AsyncSessionLocal() as db:
            row = (await db.execute(select(ApprovalRequest).where(ApprovalRequest.id == appr_id))).scalars().first()
            row.status = "approved"
            await db.commit()

        # 5. Redeeming with tampered arguments fails binding check
        tampered = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={
                "jsonrpc": "2.0",
                "id": "appr-3",
                "method": "tools/call",
                "params": {
                    "name": "cloud_cache.get_quota",
                    "arguments": {"scope": "tampered"},
                    "_meta": {"approval_id": appr_id, "approval_token": appr_token},
                },
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert tampered.status_code == 403
        assert "binding mismatch" in tampered.json()["error"]["message"].lower()

        # 6. Redeeming with exact arguments executes once
        redeemed = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={
                "jsonrpc": "2.0",
                "id": "appr-4",
                "method": "tools/call",
                "params": {
                    "name": "cloud_cache.get_quota",
                    "arguments": {"scope": "prod"},
                    "_meta": {"approval_id": appr_id, "approval_token": appr_token},
                },
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert redeemed.status_code == 200
        assert redeemed.json()["result"]["isError"] is False

        # 7. Replaying the same approval_id a second time is denied (single-use)
        replayed = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={
                "jsonrpc": "2.0",
                "id": "appr-5",
                "method": "tools/call",
                "params": {
                    "name": "cloud_cache.get_quota",
                    "arguments": {"scope": "prod"},
                    "_meta": {"approval_id": appr_id, "approval_token": appr_token},
                },
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert replayed.status_code == 403
        assert "not redeemable" in replayed.json()["error"]["message"].lower()


@pytest.mark.asyncio
async def test_broken_policy_fails_closed():
    ws_slug = f"ws-fail-{uuid.uuid4().hex[:8]}"
    async with AsyncSessionLocal() as db:
        base_ws = (await db.execute(select(Workspace).limit(1))).scalars().first()
        ws = Workspace(
            organization_id=base_ws.organization_id,
            name="Fail Closed WS",
            slug=ws_slug,
            default_policy_mode="allow",
            fail_behavior="fail_closed",
        )
        db.add(ws)
        await db.flush()
        db.add(MCPServer(workspace_id=ws.id, name="Cache", slug="cloud-cache", endpoint_url="http://127.0.0.1:8001"))
        db.add(Policy(workspace_id=ws.id, name="corrupt-policy", enabled=True, priority=1, definition_json={}, definition_yaml=": invalid: [yaml"))
        await db.commit()

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.post(
            f"/mcp/{ws_slug}/cloud-cache",
            json={"jsonrpc": "2.0", "id": "fc-1", "method": "tools/call", "params": {"name": "cloud_cache.get_quota", "arguments": {}}},
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert resp.status_code == 403
        assert resp.json()["error"]["data"]["rule_id"] == "policy-parse-error"


@pytest.mark.asyncio
async def test_builtin_database_sql_guards():
    ws_slug = f"ws-db-{uuid.uuid4().hex[:8]}"
    async with AsyncSessionLocal() as db:
        base_ws = (await db.execute(select(Workspace).limit(1))).scalars().first()
        ws = Workspace(
            organization_id=base_ws.organization_id,
            name="DB Guard WS",
            slug=ws_slug,
            default_policy_mode="allow",
            fail_behavior="fail_closed",
        )
        db.add(ws)
        await db.flush()
        db.add(MCPServer(workspace_id=ws.id, name="DB", slug="database", endpoint_url="http://127.0.0.1:8001"))
        await db.commit()

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        sqli = await client.post(
            f"/mcp/{ws_slug}/database",
            json={
                "jsonrpc": "2.0",
                "id": "db-1",
                "method": "tools/call",
                "params": {"name": "database.query_table", "arguments": {"table_name": "agents; DROP TABLE users;--"}},
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert sqli.status_code == 400
        assert sqli.json()["error"]["code"] == -32602

        raw_sql = await client.post(
            f"/mcp/{ws_slug}/database",
            json={
                "jsonrpc": "2.0",
                "id": "db-2",
                "method": "tools/call",
                "params": {"name": "database.execute_sql", "arguments": {"query": "DROP TABLE agents;"}},
            },
            headers={"x-mcp-agent-id": "TestAgent"},
        )
        assert raw_sql.status_code == 403
        assert raw_sql.json()["error"]["data"]["rule_id"] == "builtin-raw-sql-disabled"
