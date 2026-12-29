# Singularity

Singularity is a local macOS app that supervises AI coding-agent sessions. It
brings sessions from tools such as Claude Code, Codex, and OpenCode into one
view, and uses a local model through Ollama to assess progress and surface
alerts. It also exposes local project knowledge through MCP.

This project is a shelved concept and is no longer maintained.

## Run from source

On an Apple Silicon Mac, install Node.js 22, pnpm 12, the Xcode Command Line
Tools, and [Ollama](https://ollama.com/). Start Ollama and run:

```sh
ollama pull qwen3:8b
pnpm install
pnpm run build:electron
pnpm start
```

Run `pnpm stop` to stop the app. To build and run tests with Node.js from a fresh
install, run `pnpm -r build && pnpm test` before building for Electron. If you
have already built for Electron, run `(cd node_modules/better-sqlite3 && pnpm dlx node-gyp@11 rebuild)`
to restore the Node.js native module first.

## License

[MIT](LICENSE). Bundled fonts use the SIL Open Font License 1.1. Their licenses
are in [the fonts directory](packages/desktop-app/src/renderer/fonts).
