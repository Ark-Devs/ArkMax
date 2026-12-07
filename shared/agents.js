// Agent CLIs the launcher offers. Colors are the per-agent accents used across both apps.
// `bin` is looked up on PATH by the Windows app; `install` is typed into a new shell if it is missing.
window.ARKMAX_AGENTS = [
  { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', bin: 'claude', color: '#FF6B35', install: 'irm https://claude.ai/install.ps1 | iex' },
  { id: 'codex', name: 'Codex', vendor: 'OpenAI', bin: 'codex', color: '#2EE6A6', install: 'npm i -g @openai/codex' },
  { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', bin: 'gemini', color: '#4D8DFF', install: 'npm i -g @google/gemini-cli' },
  { id: 'copilot', name: 'Copilot CLI', vendor: 'GitHub', bin: 'copilot', color: '#C17BFF', install: 'npm i -g @github/copilot' },
  { id: 'opencode', name: 'OpenCode', vendor: 'SST', bin: 'opencode', color: '#FFD23F', install: 'npm i -g opencode-ai' },
  { id: 'shell', name: 'Shell', vendor: 'PowerShell', bin: null, color: '#EAEAEA', install: null },
];
window.agentById = (id) => ARKMAX_AGENTS.find((a) => a.id === id) || ARKMAX_AGENTS.find((a) => a.id === 'shell');
