/* 零构建静态检查：只检查 data/public/*.js，不打包、不改浏览器产物。
   CI 运行：npx --yes eslint@9 data/public/*.js
   跨脚本共享的全局词法声明见 tools/eslint-globals.json（由 app.js 等顶层声明产生）。 */
import { readFileSync } from 'node:fs';

const sharedGlobals = JSON.parse(
  readFileSync(new URL('./tools/eslint-globals.json', import.meta.url), 'utf8')
);

export default [
  {
    ignores: ['data/public/qrcode.bundle.js'],
    files: ['data/public/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        // 浏览器标准全局
        window: 'readonly', document: 'readonly', navigator: 'readonly',
        location: 'readonly', history: 'readonly', console: 'readonly',
        performance: 'readonly', localStorage: 'readonly', sessionStorage: 'readonly',
        fetch: 'readonly', WebSocket: 'readonly', EventSource: 'readonly',
        setTimeout: 'readonly', clearTimeout: 'readonly',
        setInterval: 'readonly', clearInterval: 'readonly',
        requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly',
        MutationObserver: 'readonly', ResizeObserver: 'readonly', IntersectionObserver: 'readonly',
        URL: 'readonly', URLSearchParams: 'readonly', Blob: 'readonly', File: 'readonly',
        FileReader: 'readonly', FormData: 'readonly', Headers: 'readonly', Request: 'readonly',
        Response: 'readonly', AbortController: 'readonly', TextEncoder: 'readonly',
        TextDecoder: 'readonly', Image: 'readonly', Audio: 'readonly',
        HTMLElement: 'readonly', Element: 'readonly', Node: 'readonly', Event: 'readonly',
        CustomEvent: 'readonly', DOMParser: 'readonly', XMLSerializer: 'readonly',
        NodeList: 'readonly', HTMLCollection: 'readonly', CSS: 'readonly',
        getComputedStyle: 'readonly', matchMedia: 'readonly', alert: 'readonly',
        confirm: 'readonly', prompt: 'readonly', encodeURIComponent: 'readonly',
        decodeURIComponent: 'readonly', btoa: 'readonly', atob: 'readonly',
        structuredClone: 'readonly', crypto: 'readonly', Intl: 'readonly',
        // 项目注入的全局
        Vue: 'readonly', PageRuntime: 'readonly', __RENDER_TRACE__: 'readonly',
        __pageRuntimeInstalled: 'writable', __uiShouldDeferRefresh: 'readonly',
        // 第三方内联库
        QRCode: 'readonly', ClipboardJS: 'readonly',
        ...Object.fromEntries(sharedGlobals.map((name) => [name, 'writable']))
      }
    },
    rules: {
      'no-undef': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-duplicate-case': 'error',
      'no-const-assign': 'error',
      'no-func-assign': 'error',
      'no-class-assign': 'error',
      'no-unreachable': 'error',
      'no-cond-assign': 'error',
      'no-sparse-arrays': 'error',
      'valid-typeof': 'error',
      'use-isnan': 'error',
      'no-unsafe-negation': 'error',
      'no-redeclare': ['error', { builtinGlobals: false }],
      'no-self-assign': 'error',
      'no-obj-calls': 'error',
      'no-unused-vars': 'off'
    }
  }
];
