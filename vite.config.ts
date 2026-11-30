import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

/**
 * Strip legacy .woff and .ttf fallbacks from KaTeX CSS so only modern .woff2
 * fonts are inlined (~2.5 MB savings).
 */
function stripLegacyKatexFonts(): Plugin {
  return {
    name: 'strip-legacy-katex-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (id.includes('katex') && id.endsWith('.css')) {
        const cleaned = code.replace(
          /,\s*url\([^)]+\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g,
          '',
        );
        return { code: cleaned, map: null };
      }
      return null;
    },
  };
}

const isSidecarBuild = process.env.BUILD_TARGET === 'sidecar';

export default defineConfig({
  plugins: isSidecarBuild ? [stripLegacyKatexFonts()] : [stripLegacyKatexFonts(), viteSingleFile()],
  build: isSidecarBuild
    ? {
        outDir: 'dist/sidecar-ui',
        emptyOutDir: true,
        target: 'es2022',
        assetsInlineLimit: 100_000_000,
        cssCodeSplit: false,
        rollupOptions: {
          input: 'index.html',
          output: {
            inlineDynamicImports: true,
            entryFileNames: 'app.js',
            chunkFileNames: 'app.js',
            assetFileNames: (assetInfo) => {
              if (assetInfo.name?.endsWith('.css')) return 'app.css';
              return 'assets/[name][extname]';
            },
          },
        },
      }
    : {
        outDir: 'dist/ui',
        emptyOutDir: true,
        target: 'es2022',
        assetsInlineLimit: 100_000_000,
        cssCodeSplit: false,
        rollupOptions: {
          input: 'index.html',
        },
      },
});
