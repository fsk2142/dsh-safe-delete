import { readFileSync } from 'node:fs'
import { defineConfig, type UserConfig } from 'tsdown'

const PACKAGE_NAME = 'dsh-safe-delete'
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version

/**
 * 宿主运行时提供的包：必须保持 external，避免 inline 后破坏 `instanceof` 与 `.volatile()` 引用语义。
 */
const HOST_PROVIDED = ['@deepseek-ai/schemastery']

/**
 * 浏览器端由宿主 loader 注入的外部依赖。
 */
const CLIENT_EXTERNALS = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives']

/**
 * Host 入口（纯回收站架构）。
 *
 * 只保留插件主入口、对外 exports 以及 CLI 按需动态 import 的最小入口集合。
 */
const hostConfig: UserConfig = {
  name: `${PACKAGE_NAME}/host`,
  entry: {
    index: 'src/index.ts',
    tools: 'src/tools.ts',
    audit: 'src/audit.ts',
    recycle: 'src/recycle.ts',
    'delete-core': 'src/delete-core.ts',
    describe: 'src/describe.ts',
  },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  target: 'node22',
  // 生产产物开启压缩以显著减小插件包体积；类型声明交由下方 dtsConfig 仅对公开 exports 生成。
  dts: false,
  minify: true,
  clean: true,
  fixedExtension: false,
  deps: { neverBundle: HOST_PROVIDED },
  outputOptions: { chunkFileNames: 'chunks/[name].js' },
}

/**
 * 公开类型声明：只为 `package.json#exports` 对外暴露的 2 个入口（`.` 与 `./tools`）生成去注释 `.d.ts`。
 */
const dtsConfig: UserConfig = {
  name: `${PACKAGE_NAME}/types`,
  entry: {
    index: 'src/index.ts',
    tools: 'src/tools.ts',
  },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  target: 'node22',
  dts: {
    emitDtsOnly: true,
    compilerOptions: { removeComments: true },
  },
  clean: false,
  fixedExtension: false,
  deps: { neverBundle: HOST_PROVIDED },
  outputOptions: { chunkFileNames: 'chunks/[name].js' },
}

/**
 * 浏览器入口：插件页里的设置表单。
 */
const clientConfig: UserConfig = {
  name: `${PACKAGE_NAME}/client`,
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  minify: true,
  clean: false,
  define: {
    __DSH_SAFE_DELETE_VERSION__: JSON.stringify(PACKAGE_VERSION),
  },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: [
      'window.__ModuleLoader__.load({',
      `\tid: ${JSON.stringify(PACKAGE_NAME)},`,
      '\tfactory: (require) => {',
    ].join('\n'),
    intro: '\t\tvar module = { exports: {} };\n\t\tvar exports = module.exports;',
    footer: '\t\treturn module.exports;\n\t}\n});',
  },
  deps: { neverBundle: [...CLIENT_EXTERNALS, ...HOST_PROVIDED] },
}

export default defineConfig([hostConfig, dtsConfig, clientConfig])
