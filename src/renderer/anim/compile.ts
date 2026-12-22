/**
 * The recipe's code, made runnable inside the locked render page. Sucrase turns its
 * TypeScript, JSX and imports into plain JavaScript; `require` answers only the modules a recipe may
 * use. This runs in the sandboxed page only, never in Cutroom's own processes.
 */

/** The modules a recipe may import, by name. */
export const RECIPE_MODULES = ['react', 'remotion', '@remotion/three', '@react-three/fiber', 'three', 'cutroom'] as const;
export type RecipeModuleName = (typeof RECIPE_MODULES)[number];

export type Transform = (code: string) => string;

/** A module as `import x from` and `import * as x from` both expect it after the imports transform. */
export function esModule(ns: Record<string, unknown>, def?: unknown): Record<string, unknown> {
  return Object.freeze({ ...ns, ...(def !== undefined ? { default: def } : {}), __esModule: true });
}

/** A `require` that answers only the allowed modules, with a plain message for anything else. */
export function recipeRequire(modules: Readonly<Record<string, unknown>>): (name: string) => unknown {
  return (name: string) => {
    if (typeof name === 'string' && Object.hasOwn(modules, name)) return modules[name];
    throw new Error(`The animation imports "${String(name).slice(0, 80)}", which is not available here. It may import ${RECIPE_MODULES.join(', ')}.`);
  };
}

/** Is this something React can render as a component? */
export function isComponent(c: unknown): boolean {
  return typeof c === 'function' || (typeof c === 'object' && c !== null && '$$typeof' in c);
}

/**
 * Compile and run the recipe module; returns its default export (the component). `transform` is
 * sucrase's in the page (passed in so this stays testable without it).
 */
export function compileRecipe(code: string, modules: Readonly<Record<string, unknown>>, transform: Transform): unknown {
  let js: string;
  try {
    js = transform(code);
  } catch (e) {
    throw new Error(`The animation's code does not compile: ${e instanceof Error ? e.message : String(e)}`);
  }
  const module: { exports: Record<string, unknown> } = { exports: {} };
  // A function made from the recipe's code: the page's own sandbox is the boundary (see protocol.ts).
  const run = new Function('require', 'module', 'exports', 'React', js) as (r: unknown, m: unknown, e: unknown, react: unknown) => void;
  run(recipeRequire(modules), module, module.exports, (modules.react as { default?: unknown } | undefined)?.default ?? modules.react);
  const exported = module.exports.default ?? (module.exports as { Animation?: unknown }).Animation;
  if (!isComponent(exported)) throw new Error('The animation must export its component as the default export: export default function Animation(props) { ... }');
  return exported;
}
