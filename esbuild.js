// Bundle the extension into `dist/` so the published vsix stays small and
// activation stays fast. `vscode` is always externalised; it is provided by
// the editor host at runtime.
//
// The 1300-entry symbol DB used to live in `src/phelCoreDocs.ts` (~460 KB
// embedded as a JS literal) and was the dominant chunk of the bundle. It now
// ships as a sibling JSON file (`assets/phel-core-docs.json` ->
// `dist/phel-core-docs.json`) and is lazy-loaded at first use; this build
// step copies it so the runtime loader can find it next to `extension.js`.
//
// The following entry points load on demand:
//
//   * `phelLanguageClient` pulls in `vscode-languageclient` (~350 KB, 68% of
//     the old single-file bundle) and only runs when `phel.lsp.enabled` is on,
//     which it is not by default;
//   * `phelDebugAdapter` pulls in `@vscode/debugadapter` and the source-map
//     machinery (~55 KB) and only runs once a debug session starts.
//
//   * `phelNreplClient` begins loading when a project first connects to nREPL.
//
// The `lazy-entries` plugin keeps a runtime `import()` of each
// sibling bundle instead of inlining it. Module names are identical under
// `out/` (tsc, F5 development host) and `dist/` (esbuild, what ships), so the
// same source loads the same way in both trees.

const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const OUT_DIR = 'dist';
const MAIN_ENTRY = 'src/extension.ts';
const LAZY_IMPORTERS = {
    './phelLanguageClient.js': MAIN_ENTRY,
    './phelDebugAdapter.js': MAIN_ENTRY,
    './phelNreplClient.js': 'src/phelNreplProvider.ts',
    './phelNreplInspector.js': 'src/phelNreplProvider.ts',
};
const LAZY_ENTRIES = Object.keys(LAZY_IMPORTERS).map((specifier) =>
    specifier.replace('./', 'src/').replace(/\.js$/, '.ts')
);

const copyAssetsPlugin = {
    name: 'copy-assets',
    setup(build) {
        const out = build.initialOptions.outdir;
        const assets = [{ from: 'assets/phel-core-docs.json', to: 'phel-core-docs.json' }];
        build.onEnd(() => {
            fs.mkdirSync(out, { recursive: true });
            for (const a of assets) {
                if (!fs.existsSync(a.from)) {
                    console.warn(`[copy-assets] missing source ${a.from}`);
                    continue;
                }
                fs.copyFileSync(a.from, path.join(out, a.to));
            }
        });
    },
};

/** The file an entry point is emitted as (`src/foo.ts` -> `foo.js`). */
const outputName = (entry) => `${path.basename(entry, '.ts')}.js`;

/** Windows spells the same absolute path with either drive-letter case. */
function isSameFile(a, b) {
    const [x, y] = [path.resolve(a), path.resolve(b)];
    return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// Keep the lazily loaded subsystems out of the main bundle. Only the main
// entry defers them: anything else importing them (including the entries
// themselves) resolves normally, so each secondary bundle stays self-contained.
//
// Failing to match would not break the build — esbuild would just inline them
// again, quietly putting 400 KB back on the activation path — so the emitted
// main bundle is checked for the runtime imports before the build is called done.
const lazyEntriesPlugin = {
    name: 'lazy-entries',
    setup(build) {
        const out = build.initialOptions.outdir;

        build.onResolve({ filter: /^\.\/phel(LanguageClient|DebugAdapter|NreplClient|NreplInspector)\.js$/ }, (args) => {
            if (!isSameFile(args.importer, LAZY_IMPORTERS[args.path])) {
                return null;
            }
            return { path: args.path, external: true };
        });

        build.onEnd((result) => {
            const main = path.join(out, outputName(MAIN_ENTRY));
            if (result.errors.length > 0 || !fs.existsSync(main)) {
                return;
            }
            const code = fs.readFileSync(main, 'utf-8');
            const inlined = LAZY_ENTRIES.map((e) => `./${outputName(e)}`).filter(
                (specifier) => !code.includes(specifier)
            );
            if (inlined.length > 0) {
                return {
                    errors: [
                        {
                            text:
                                `${main} inlined ${inlined.join(', ')}: the lazy-entries ` +
                                'resolver did not match, so a deferred bundle is back on ' +
                                'the activation path.',
                        },
                    ],
                };
            }
        });
    },
};

// `npm run bundle:report` reads this back to show what each bundle is made of.
const writeMetafilePlugin = {
    name: 'write-metafile',
    setup(build) {
        const out = build.initialOptions.outdir;
        build.onEnd((result) => {
            if (!result.metafile) {
                return;
            }
            fs.mkdirSync(out, { recursive: true });
            fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(result.metafile));
        });
    },
};

const ctx = esbuild.context({
    entryPoints: [MAIN_ENTRY, ...LAZY_ENTRIES],
    bundle: true,
    outdir: OUT_DIR,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    external: ['vscode'],
    sourcemap: !production,
    minify: production,
    metafile: true,
    logLevel: 'info',
    plugins: [lazyEntriesPlugin, copyAssetsPlugin, writeMetafilePlugin],
});

if (watch) {
    ctx.then((c) => c.watch()).catch(() => process.exit(1));
} else {
    ctx.then((c) => c.rebuild().then(() => c.dispose())).catch(() => process.exit(1));
}
