import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("Harness diagnostics, plugin catalog, and skill discovery use the canonical v2 host routes", () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  mkdirSync(residue, { recursive: true });
  const root = mkdtempSync(join(residue, "capability-readiness-"));
  try {
    const code = `
import os,sys,asyncio
os.environ['VINIPER_UI_DATA_DIR']=sys.argv[1]
sys.path.insert(0,'resources/viniper-ui')
import server
from pathlib import Path
class Port:
    fail=False
    mcp_connected=False
    async def control(self, op, **kwargs):
        if self.fail: raise RuntimeError('bridge offline')
        if op == 'plugins.snapshot':
            return {'plugins':[{'id':'mcp.workstation-loopback','name':'Viniper 本机 MCP','status':'available' if self.mcp_connected else 'unavailable','tools':['mcp.workstation-loopback.workstation.identity'],'built_in':False}]}
        return {'mcp':self.mcp_connected,'collaboration':True,'subagents':True}
port=Port()
server.VINIPER_TRANSPORT.application_port=port
registered_paths={getattr(route,'path','') for route in server.app.routes}
for retired in (
    '/api/provider/test',
    '/api/capabilities',
    '/api/configuration-matrix',
    '/api/harness/snapshot',
    '/api/harness/action',
    '/api/filesystem/roots',
    '/api/filesystem/children',
    '/api/filesystem/folders',
    '/api/desktop/shortcut',
    '/api/collaboration/{session_id}',
    '/api/compress/{session_id}',
):
    assert retired not in registered_paths, f'retired route still registered: {retired}'
async def check():
    diag=await server.diagnostics()
    assert any(item['label']=='Harness Runtime' and item['ok'] for item in diag['checks'])
    plugins=await server.list_plugins(mode='viniper')
    assert plugins['plugins'][0]['status']=='unavailable'
    port.mcp_connected=True
    plugins=await server.list_plugins(mode='viniper')
    assert plugins['plugins'][0]['status']=='available'
    port.fail=True
    try:
        await server.diagnostics()
        raise AssertionError('expected diagnostics to surface bridge failure')
    except RuntimeError as exc:
        assert 'bridge offline' in str(exc)
    project=Path(sys.argv[1])/'project'
    skill=project/'.agents'/'skills'/'local-check'/'SKILL.md'
    skill.parent.mkdir(parents=True)
    skill.write_text('---\\nname: Local check\\ndescription: Offline fixture\\n---\\n# Check\\n')
    server.default_session_workdir=lambda: project
    first=await server.list_skills(mode='viniper',refresh=True)
    record=next(item for item in first['skills'] if item['command']=='local-check')
    detail=await server.read_skill(record['id'],mode='viniper')
    assert 'Offline fixture' in detail['content']
    skill.write_text('---\\nname: Updated check\\n---\\n# Updated\\n')
    second=await server.list_skills(mode='viniper',refresh=True)
    assert next(item for item in second['skills'] if item['command']=='local-check')['name']=='Updated check'
    expanded=server.expand_skill_prompt('/local-check 核对题号',str(project))
    assert '<skill>' in expanded and '# Updated' in expanded and '核对题号' in expanded
    created=server.skill_catalog.create_personal({'name':'二次函数检验','description':'验算区间极值与端点','instructions':'逐一核对定义域与对称轴。'})
    assert created['id'].startswith('viniper-user:flow-')
    personal=await server.read_skill(created['id'],mode='viniper')
    assert personal['editable'] is True
    try:
        server.skill_catalog.update_file(created['id'],{'original':'stale','content':'# New\\n'},workdir=str(project))
        raise AssertionError('expected stale original conflict')
    except server.SkillError as exc:
        assert exc.status_code == 409
    server.skill_catalog.update_file(created['id'],{'original':personal['content'],'content':personal['content']+'\\n补充端点验算。\\n'},workdir=str(project))
    reread=await server.read_skill(created['id'],mode='viniper')
    assert '补充端点验算。' in reread['content']
asyncio.run(check())
print('PASS: capability readiness')
`;
    const python = process.platform === "win32" ? "py" : "python3";
    const result = spawnSync(python, [...(process.platform === "win32" ? ["-3"] : []), "-B", "-c", code, root], { encoding: "utf8", timeout: 20000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PASS: capability readiness/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
