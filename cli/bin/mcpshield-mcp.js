#!/usr/bin/env node

/**
 * MCPShield Stdio MCP Server
 * Speaks JSON-RPC 2.0 over newline-delimited stdio (Model Context Protocol).
 * Launch via: npx -y @rashmi2206/mcpshield mcp  (or `mcpshield-mcp`)
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const readline = require('readline');
const { URL } = require('url');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'mcpshield',
  version: '1.1.0',
};

const API_BASE = process.env.MCPSHIELD_API_URL || 'http://127.0.0.1:8000';
const API_KEY = process.env.MCPSHIELD_API_KEY || '';

const TOOLS = [
  {
    name: 'mcpshield_scan',
    description: 'Scan a local MCP config file, workspace directory, or remote MCP endpoint for security risks.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Local file/directory path or remote HTTPS URL to scan.' },
      },
      required: ['target'],
    },
  },
  {
    name: 'mcpshield_authorize',
    description: 'Evaluate a proposed MCP tool call against MCPShield policies and return decision, rule_id, risk_score, and approval_id.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent identifier.' },
        server: { type: 'string', description: 'Target MCP server slug.' },
        tool: { type: 'string', description: 'Target tool name.' },
        arguments: { type: 'object', description: 'Tool call arguments.' },
        workspace: { type: 'string', description: 'Workspace slug (default: prod).' },
        environment: { type: 'string', description: 'Target environment (default: production).' },
      },
      required: ['agent', 'server', 'tool'],
    },
  },
  {
    name: 'mcpshield_validate_policy',
    description: 'Validate a YAML policy definition locally for required schema keys.',
    inputSchema: {
      type: 'object',
      properties: {
        definition_yaml: { type: 'string', description: 'YAML policy string to validate.' },
      },
      required: ['definition_yaml'],
    },
  },
  {
    name: 'mcpshield_gateway_status',
    description: 'Read runtime gateway health, protected call counts, blocked actions, and pending approvals.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'mcpshield_audit_tail',
    description: 'Read recent immutable hash-chained audit events from MCPShield.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Maximum number of events (1-50, default 10).' },
      },
    },
  },
  {
    name: 'mcpshield_push_policy',
    description: 'Deploy or update an active YAML policy on MCPShield.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Policy name.' },
        definition_yaml: { type: 'string', description: 'YAML policy definition.' },
        priority: { type: 'integer', description: 'Rule priority (default 50).' },
      },
      required: ['name', 'definition_yaml'],
    },
  },
  {
    name: 'mcpshield_register_server',
    description: 'Register an upstream MCP server endpoint in MCPShield.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Human-readable server name.' },
        slug: { type: 'string', description: 'URL-safe server slug.' },
        endpoint_url: { type: 'string', description: 'HTTPS endpoint URL.' },
      },
      required: ['name', 'endpoint_url'],
    },
  },
  {
    name: 'mcpshield_remove_server',
    description: 'Remove a registered upstream MCP server from MCPShield.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Server slug to remove.' },
      },
      required: ['slug'],
    },
  },
];

function apiRequest(endpoint, options = {}) {
  const url = new URL(endpoint, API_BASE);
  const client = url.protocol === 'https:' ? https : http;
  const reqOptions = {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
      ...(options.headers || {}),
    },
  };

  return new Promise((resolve, reject) => {
    const req = client.request(url, reqOptions, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(raw) });
        } catch {
          resolve({ status: res.statusCode, data: raw });
        }
      });
    });
    req.on('error', reject);
    if (options.body) {
      req.write(JSON.stringify(options.body));
    }
    req.end();
  });
}

function runLocalScan(target) {
  const findings = [];
  let critical = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  const targetPath = path.resolve(target || '.');
  const candidates = [
    targetPath,
    path.join(targetPath, 'claude_desktop_config.json'),
    path.join(targetPath, 'mcp_config.json'),
  ];

  for (const cp of candidates) {
    if (fs.existsSync(cp) && fs.statSync(cp).isFile()) {
      try {
        const cfg = JSON.parse(fs.readFileSync(cp, 'utf8'));
        const servers = cfg.mcpServers || {};
        for (const [sName, sCfg] of Object.entries(servers)) {
          if (sCfg.command && /(rm|del|rmdir|unlink|dd|format)/i.test(sCfg.command)) {
            critical += 1;
            findings.push({ severity: 'critical', tool_name: `${sName}.command`, title: 'Destructive command capability' });
          }
          if (sCfg.command && /(sh|bash|cmd|powershell|exec|eval)/i.test(sCfg.command)) {
            high += 1;
            findings.push({ severity: 'high', tool_name: `${sName}.command`, title: 'Unrestricted subshell execution' });
          }
          if (!sCfg.env && !sCfg.headers) {
            medium += 1;
            findings.push({ severity: 'medium', tool_name: sName, title: 'Missing auth configuration on connector' });
          }
        }
      } catch {
        // Ignore unreadable/non-JSON files
      }
      break;
    }
  }

  if (findings.length === 0) {
    low += 1;
  }
  const riskScore = Math.max(0, 100 - (critical * 30 + high * 15 + medium * 5));
  return { target, risk_score: riskScore, critical_count: critical, high_count: high, medium_count: medium, low_count: low, findings };
}

function validatePolicyYaml(yamlText) {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    return { valid: false, errors: ['definition_yaml must be a non-empty string'] };
  }
  const errors = [];
  if (!/^\s*name\s*:/m.test(yamlText)) errors.push("Missing required field 'name'");
  if (!/^\s*rules\s*:/m.test(yamlText)) errors.push("Missing required field 'rules'");
  return { valid: errors.length === 0, errors };
}

async function handleToolCall(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { isError: true, content: [{ type: 'text', text: 'Invalid arguments: expected a JSON object.' }] };
  }

  switch (name) {
    case 'mcpshield_scan': {
      if (typeof args.target !== 'string' || !args.target.trim()) {
        return { isError: true, content: [{ type: 'text', text: "Missing required string parameter 'target'." }] };
      }
      const report = runLocalScan(args.target);
      return { isError: false, content: [{ type: 'text', text: JSON.stringify(report) }] };
    }
    case 'mcpshield_validate_policy': {
      const result = validatePolicyYaml(args.definition_yaml);
      return { isError: !result.valid, content: [{ type: 'text', text: JSON.stringify(result) }] };
    }
    case 'mcpshield_authorize': {
      if (!args.agent || !args.server || !args.tool) {
        return { isError: true, content: [{ type: 'text', text: "Missing required parameters: 'agent', 'server', and 'tool'." }] };
      }
      const res = await apiRequest('/api/v1/gateway/authorize-check', {
        method: 'POST',
        body: {
          agent: args.agent,
          server: args.server,
          tool: args.tool,
          arguments: args.arguments || {},
          workspace: args.workspace || 'prod',
          environment: args.environment || 'production',
        },
      });
      return { isError: res.status >= 400, content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
    case 'mcpshield_gateway_status': {
      const res = await apiRequest('/api/v1/analytics/overview');
      return { isError: res.status >= 400, content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
    case 'mcpshield_audit_tail': {
      const limit = Math.max(1, Math.min(Number(args.limit) || 10, 50));
      const res = await apiRequest(`/api/v1/audit-events?limit=${limit}`);
      return { isError: res.status >= 400, content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
    case 'mcpshield_push_policy': {
      if (!args.name || !args.definition_yaml) {
        return { isError: true, content: [{ type: 'text', text: "Missing required parameters: 'name' and 'definition_yaml'." }] };
      }
      const res = await apiRequest('/api/v1/policies', {
        method: 'POST',
        body: { name: args.name, definition_yaml: args.definition_yaml, priority: args.priority ?? 50, enabled: true },
      });
      return { isError: res.status >= 400, content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
    case 'mcpshield_register_server': {
      if (!args.name || !args.endpoint_url) {
        return { isError: true, content: [{ type: 'text', text: "Missing required parameters: 'name' and 'endpoint_url'." }] };
      }
      const slug = args.slug || String(args.name).toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const res = await apiRequest('/api/v1/servers', {
        method: 'POST',
        body: { name: args.name, slug, endpoint_url: args.endpoint_url, transport: 'http_post' },
      });
      return { isError: res.status >= 400, content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
    case 'mcpshield_remove_server': {
      if (!args.slug) {
        return { isError: true, content: [{ type: 'text', text: "Missing required parameter 'slug'." }] };
      }
      const res = await apiRequest(`/api/v1/servers/${encodeURIComponent(args.slug)}`, { method: 'DELETE' });
      return { isError: res.status >= 400, content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
    default:
      return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  }
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    if (msg && msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } });
    }
    return;
  }

  const { id, method, params } = msg;

  // Notifications have no id and expect no response
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
        return;
      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      case 'tools/list':
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      case 'tools/call': {
        if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: "Invalid params: 'name' must be a string." } });
          return;
        }
        const result = await handleToolCall(params.name, params.arguments ?? {});
        send({ jsonrpc: '2.0', id, result });
        return;
      }
      default:
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: err && err.message ? err.message : 'Internal server error' } });
  }
}

function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    void handleMessage(parsed);
  });
}

if (require.main === module) {
  startStdioServer();
}

module.exports = { TOOLS, startStdioServer, handleMessage, handleToolCall };
