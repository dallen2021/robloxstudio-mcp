import { texturePackRisk } from '../texture-pack-guard.js';

const luau = (code: string, tool = 'execute_luau') => texturePackRisk(tool, { code });

describe('texturePackRisk', () => {
  test.each([
    'local b=Instance.new("SurfaceAppearance") b.ColorMap="rbxassetid://87942105598498" b.Parent=d',
    'b.NormalMap = id',
    'b.RoughnessMapContent = Content.fromUri("rbxassetid://1")',
    'b["MetalnessMap"] = "rbxassetid://1"',
    'a.AlphaMode = Enum.AlphaMode.Transparency',
    'print("--") b.ColorMap = id',
    'b.ColorMap = "" b.NormalMap = id',
  ])('refuses %s', (code) => {
    for (const tool of ['execute_luau', 'eval_server_runtime', 'eval_client_runtime']) {
      expect(luau(code, tool)).toMatch(/^texture_pack_risk: nothing was run/);
    }
  });

  test.each([
    'table.insert(o, a.ColorMap) return a.NormalMap',
    'return a.ColorMap == "rbxassetid://1", a.AlphaMode == Enum.AlphaMode.Overlay',
    'a.ColorMap = ""',
    'a.ColorMapContent = Content.none',
    'a.ColorMapContent = Content.fromObject(image)',
    'a.AlphaMode = Enum.AlphaMode.Overlay',
    '-- b.ColorMap = id\nreturn 1',
    '--[[ b.ColorMap = id ]] return 1',
    'config.ColorMap = 3 -- texture-pack-ok: a plain table',
    'a.Parent = nil',
  ])('lets through %s', (code) => {
    expect(luau(code)).toBeUndefined();
  });

  test('covers set_properties', () => {
    expect(texturePackRisk('set_properties', { properties: { NormalMap: 'rbxassetid://1' } })).toMatch(/NormalMap/);
    expect(texturePackRisk('set_properties', { properties: { Transparency: 1, ColorMap: '' } })).toBeUndefined();
    expect(texturePackRisk('set_properties', { dryRun: true, properties: { ColorMap: 'rbxassetid://1' } })).toBeUndefined();
    expect(texturePackRisk('set_properties', {})).toBeUndefined();
  });

  test('leaves other tools alone', () => {
    expect(luau('b.ColorMap = id', 'set_script_source')).toBeUndefined();
  });
});
