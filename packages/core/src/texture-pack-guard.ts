/**
 * Refuses calls that would make Studio upload a texture pack (dallen fork).
 *
 * When a map or AlphaMode changes on a SurfaceAppearance or MaterialVariant in an
 * open window, Studio makes a new TexturePack within seconds, owned by the
 * signed-in personal account, never the group. Nothing logs it, and the pack
 * cannot be archived. Checks of the place file cannot see it, because the file is fine.
 */

const MAPS = '(?:ColorMap|NormalMap|RoughnessMap|MetalnessMap|EmissiveMask)(?:Content)?';
const LUAU_TOOLS = new Set(['execute_luau', 'eval_server_runtime', 'eval_client_runtime']);

// Clearing a map or giving it an in-memory picture (Content.fromObject) uploads nothing.
const HARMLESS = String.raw`(?:""|''|nil\b|Content\s*\.\s*(?:none\b|fromObject\b))`;
const SETS_MAP = new RegExp(String.raw`(?:\.|\[\s*["'])${MAPS}(?:["']\s*\])?\s*=(?!=)\s*(?!\s|${HARMLESS})`);
const SETS_ALPHA = /\.\s*AlphaMode\s*=(?!=)\s*(?!\s|Enum\s*\.\s*AlphaMode\s*\.\s*Overlay\b)/;
const MAP_PROPERTY = new RegExp(`^(?:${MAPS}|AlphaMode)$`);
const ALLOWED = /--\s*texture-pack-ok:\s*\S/;

/** Drops comments, so a note about a map is not taken for setting one. Strings stay as they are. */
function withoutComments(code: string): string {
  return code.replace(
    /"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*/g,
    (match) => (match.startsWith('--') ? ' ' : match),
  );
}

/** Why this call would make a texture pack on the personal account, or undefined when it would not. */
export function texturePackRisk(tool: string, args: Record<string, unknown>): string | undefined {
  if (tool === 'set_properties') {
    const properties = args.properties;
    if (args.dryRun === true || typeof properties !== 'object' || properties === null) return undefined;
    const risky = Object.entries(properties).find(([name, value]) => MAP_PROPERTY.test(name) && value !== '' && value !== null);
    return risky && message(risky[0], false);
  }
  if (!LUAU_TOOLS.has(tool) || typeof args.code !== 'string' || ALLOWED.test(args.code)) return undefined;
  const found = SETS_MAP.exec(withoutComments(args.code)) ?? SETS_ALPHA.exec(withoutComments(args.code));
  return found ? message(found[0].replace(/[^A-Za-z]/g, ''), true) : undefined;
}

function message(property: string, luau: boolean): string {
  return `texture_pack_risk: nothing was run. Setting ${property} in an open Studio window makes Studio upload a texture `
    + 'pack to the signed-in personal account within seconds, and it cannot be removed. Change the map in the source files, '
    + 'make its group-owned pack, and open a new copy of the place; or compare in an offline render.'
    + (luau
      ? ' If this code does not touch a SurfaceAppearance or MaterialVariant, add the comment "-- texture-pack-ok: <reason>" and send it again.'
      : '');
}
