// Curated color scheme catalog, WCAG contrast helpers, and format converters
// (Windows Terminal JSON, iTerm2 .itermcolors XML plist, Ghostty theme files).

export interface TerminalPalette {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export interface ColorScheme {
  id: string
  name: string
  appearance: 'dark' | 'light' | 'adaptive'
  builtIn?: boolean
  palette: TerminalPalette
  /** Optional light variant when appearance === 'adaptive'. */
  lightPalette?: TerminalPalette
}

export const PALETTE_KEYS: (keyof TerminalPalette)[] = [
  'background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'
]

export const ANSI_KEYS: (keyof TerminalPalette)[] = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'
]

const BYNDERY_DARK: TerminalPalette = {
  background: '#141312',
  foreground: '#edeae4',
  cursor: '#4fd1a5',
  cursorAccent: '#141312',
  selectionBackground: 'rgba(79, 209, 165, 0.24)',
  black: '#23211e',
  red: '#e57373',
  green: '#5cd6a9',
  yellow: '#e6b467',
  blue: '#7aa7e0',
  magenta: '#c594d9',
  cyan: '#5fc4c4',
  white: '#ddd8ce',
  brightBlack: '#68635c',
  brightRed: '#f28b8b',
  brightGreen: '#7be3bc',
  brightYellow: '#f2c87e',
  brightBlue: '#95bdf0',
  brightMagenta: '#d8aee8',
  brightCyan: '#7ad8d8',
  brightWhite: '#f7f5f0'
}

const BYNDERY_LIGHT: TerminalPalette = {
  background: '#faf8f5',
  foreground: '#211f1c',
  cursor: '#1a8b68',
  cursorAccent: '#faf8f5',
  selectionBackground: 'rgba(26, 139, 104, 0.18)',
  black: '#1e1c19',
  red: '#b42318',
  green: '#146c4e',
  yellow: '#8a5308',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0f6b6e',
  white: '#475569',
  brightBlack: '#57534e',
  brightRed: '#c81e1e',
  brightGreen: '#157347',
  brightYellow: '#945805',
  brightBlue: '#2557b8',
  brightMagenta: '#862e9c',
  brightCyan: '#0e747a',
  brightWhite: '#1e293b'
}

const SHELL_POWERSHELL_DARK: TerminalPalette = {
  background: '#0e1525',
  foreground: '#e6eef8',
  cursor: '#38bdf8',
  cursorAccent: '#0e1525',
  selectionBackground: 'rgba(56, 189, 248, 0.25)',
  black: '#1a2438',
  red: '#f87171',
  green: '#4ade80',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#38bdf8',
  white: '#cbd5e1',
  brightBlack: '#7b8da6',
  brightRed: '#fca5a5',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#7dd3fc',
  brightWhite: '#f8fafc'
}

const SHELL_POWERSHELL_LIGHT: TerminalPalette = {
  background: '#f5f8fc',
  foreground: '#0f172a',
  cursor: '#0284c7',
  cursorAccent: '#f5f8fc',
  selectionBackground: 'rgba(2, 132, 199, 0.18)',
  black: '#0f172a',
  red: '#be123c',
  green: '#047857',
  yellow: '#8c5200',
  blue: '#1d4ed8',
  magenta: '#6d28d9',
  cyan: '#0369a1',
  white: '#475569',
  brightBlack: '#526074',
  brightRed: '#b91c1c',
  brightGreen: '#0f766e',
  brightYellow: '#9a5500',
  brightBlue: '#1e40af',
  brightMagenta: '#7c3aed',
  brightCyan: '#026aa7',
  brightWhite: '#0f172a'
}

const SHELL_CMD_DARK: TerminalPalette = {
  background: '#121316',
  foreground: '#e6e8ec',
  cursor: '#f4f5f7',
  cursorAccent: '#121316',
  selectionBackground: 'rgba(110, 168, 254, 0.26)',
  black: '#1f2228',
  red: '#f07178',
  green: '#5cc98f',
  yellow: '#e5b567',
  blue: '#6ea8fe',
  magenta: '#c792ea',
  cyan: '#56c8d8',
  white: '#ced4da',
  brightBlack: '#7c828d',
  brightRed: '#ff8b92',
  brightGreen: '#7be0aa',
  brightYellow: '#f4cc7f',
  brightBlue: '#8ec0ff',
  brightMagenta: '#dbb0f7',
  brightCyan: '#7ae0ee',
  brightWhite: '#f8f9fa'
}

const SHELL_CMD_LIGHT: TerminalPalette = {
  background: '#f8f9fa',
  foreground: '#181a1f',
  cursor: '#1f2937',
  cursorAccent: '#f8f9fa',
  selectionBackground: 'rgba(29, 78, 216, 0.16)',
  black: '#181a1f',
  red: '#b91c1c',
  green: '#157347',
  yellow: '#8a5800',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0f6e78',
  white: '#4b5563',
  brightBlack: '#525866',
  brightRed: '#c81e1e',
  brightGreen: '#166534',
  brightYellow: '#925c00',
  brightBlue: '#2553b8',
  brightMagenta: '#86198f',
  brightCyan: '#0e7490',
  brightWhite: '#111827'
}

const SHELL_GITBASH_DARK: TerminalPalette = {
  background: '#15171c',
  foreground: '#ece7df',
  cursor: '#e58d58',
  cursorAccent: '#15171c',
  selectionBackground: 'rgba(229, 141, 88, 0.25)',
  black: '#23262e',
  red: '#ec7464',
  green: '#5bc98b',
  yellow: '#e8b55d',
  blue: '#76a9ec',
  magenta: '#cf93dc',
  cyan: '#5cc3c3',
  white: '#d4cec3',
  brightBlack: '#858079',
  brightRed: '#f5917e',
  brightGreen: '#7de0a8',
  brightYellow: '#f5ca7a',
  brightBlue: '#96c0f8',
  brightMagenta: '#e0aef0',
  brightCyan: '#7ad9d9',
  brightWhite: '#f7f3ec'
}

const SHELL_GITBASH_LIGHT: TerminalPalette = {
  background: '#f9f6f1',
  foreground: '#241f1b',
  cursor: '#c2410c',
  cursorAccent: '#f9f6f1',
  selectionBackground: 'rgba(194, 65, 12, 0.16)',
  black: '#241f1b',
  red: '#b82d22',
  green: '#18704a',
  yellow: '#8a5508',
  blue: '#2357a0',
  magenta: '#81358a',
  cyan: '#0f6d73',
  white: '#57534e',
  brightBlack: '#5c544d',
  brightRed: '#c2381c',
  brightGreen: '#1c7a52',
  brightYellow: '#965a06',
  brightBlue: '#1d4ed8',
  brightMagenta: '#8e3c99',
  brightCyan: '#14747a',
  brightWhite: '#1c1917'
}

const SHELL_WSL_DARK: TerminalPalette = {
  background: '#1e131c',
  foreground: '#f2eaf0',
  cursor: '#f47448',
  cursorAccent: '#1e131c',
  selectionBackground: 'rgba(244, 116, 72, 0.26)',
  black: '#2f1e2c',
  red: '#f2746b',
  green: '#60d394',
  yellow: '#f0be63',
  blue: '#7eb2f7',
  magenta: '#d69ae6',
  cyan: '#5fd0d0',
  white: '#d9cdd6',
  brightBlack: '#968292',
  brightRed: '#fa9470',
  brightGreen: '#84e6af',
  brightYellow: '#fad37f',
  brightBlue: '#9cc6ff',
  brightMagenta: '#e6b8f2',
  brightCyan: '#82e3e3',
  brightWhite: '#faf5f9'
}

const SHELL_WSL_LIGHT: TerminalPalette = {
  background: '#fbf7fa',
  foreground: '#2a1b26',
  cursor: '#c84418',
  cursorAccent: '#fbf7fa',
  selectionBackground: 'rgba(200, 68, 24, 0.17)',
  black: '#2a1b26',
  red: '#b9252c',
  green: '#18704c',
  yellow: '#8a5406',
  blue: '#2756a8',
  magenta: '#7d2e83',
  cyan: '#0e6d78',
  white: '#5b4b57',
  brightBlack: '#63525f',
  brightRed: '#c23c14',
  brightGreen: '#1c7852',
  brightYellow: '#965905',
  brightBlue: '#1e4db7',
  brightMagenta: '#8c3294',
  brightCyan: '#127480',
  brightWhite: '#241520'
}

const SHELL_ZSH_DARK: TerminalPalette = {
  background: '#111615',
  foreground: '#e6f0ec',
  cursor: '#34d399',
  cursorAccent: '#111615',
  selectionBackground: 'rgba(52, 211, 153, 0.24)',
  black: '#1d2624',
  red: '#f07582',
  green: '#4ad49d',
  yellow: '#e8be66',
  blue: '#74acf5',
  magenta: '#ca96e8',
  cyan: '#53cfc8',
  white: '#c8d6d1',
  brightBlack: '#758a84',
  brightRed: '#f8939e',
  brightGreen: '#74e6b7',
  brightYellow: '#f5d282',
  brightBlue: '#93c2ff',
  brightMagenta: '#dcb3f5',
  brightCyan: '#7ae3dd',
  brightWhite: '#f2faf7'
}

const SHELL_ZSH_LIGHT: TerminalPalette = {
  background: '#f5faf8',
  foreground: '#12211d',
  cursor: '#059669',
  cursorAccent: '#f5faf8',
  selectionBackground: 'rgba(5, 150, 105, 0.17)',
  black: '#12211d',
  red: '#b82436',
  green: '#0d7251',
  yellow: '#875405',
  blue: '#1f55ad',
  magenta: '#7c3094',
  cyan: '#0c6d75',
  white: '#445954',
  brightBlack: '#4d635d',
  brightRed: '#c42c3e',
  brightGreen: '#0f7a57',
  brightYellow: '#915a04',
  brightBlue: '#1d4ed8',
  brightMagenta: '#8a36a3',
  brightCyan: '#0d767f',
  brightWhite: '#0f1f1b'
}

export const BUILTIN_SCHEMES: ColorScheme[] = [
  {
    id: 'byndery',
    name: 'Byndery (Adaptive)',
    appearance: 'adaptive',
    builtIn: true,
    palette: BYNDERY_DARK,
    lightPalette: BYNDERY_LIGHT
  },
  {
    id: 'byndery-dark',
    name: 'Byndery Dark',
    appearance: 'dark',
    builtIn: true,
    palette: BYNDERY_DARK
  },
  {
    id: 'byndery-light',
    name: 'Byndery Light',
    appearance: 'light',
    builtIn: true,
    palette: BYNDERY_LIGHT
  },
  {
    id: 'shell-powershell',
    name: 'PowerShell',
    appearance: 'adaptive',
    builtIn: true,
    palette: SHELL_POWERSHELL_DARK,
    lightPalette: SHELL_POWERSHELL_LIGHT
  },
  {
    id: 'shell-cmd',
    name: 'Command Prompt',
    appearance: 'adaptive',
    builtIn: true,
    palette: SHELL_CMD_DARK,
    lightPalette: SHELL_CMD_LIGHT
  },
  {
    id: 'shell-gitbash',
    name: 'Git Bash',
    appearance: 'adaptive',
    builtIn: true,
    palette: SHELL_GITBASH_DARK,
    lightPalette: SHELL_GITBASH_LIGHT
  },
  {
    id: 'shell-wsl',
    name: 'WSL',
    appearance: 'adaptive',
    builtIn: true,
    palette: SHELL_WSL_DARK,
    lightPalette: SHELL_WSL_LIGHT
  },
  {
    id: 'shell-zsh',
    name: 'Zsh',
    appearance: 'adaptive',
    builtIn: true,
    palette: SHELL_ZSH_DARK,
    lightPalette: SHELL_ZSH_LIGHT
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', cursorAccent: '#1e1e2e',
      selectionBackground: 'rgba(137, 180, 250, 0.25)',
      black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
      blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
      brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af',
      brightBlue: '#89b4fa', brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#a6adc8'
    }
  },
  {
    id: 'catppuccin-macchiato',
    name: 'Catppuccin Macchiato',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#24273a', foreground: '#cad3f5', cursor: '#f4dbd6', cursorAccent: '#24273a',
      selectionBackground: 'rgba(138, 173, 244, 0.25)',
      black: '#494d64', red: '#ed8796', green: '#a6da95', yellow: '#eed49f',
      blue: '#8aadf4', magenta: '#f5bde6', cyan: '#8bd5ca', white: '#b8c0e0',
      brightBlack: '#5b6078', brightRed: '#ed8796', brightGreen: '#a6da95', brightYellow: '#eed49f',
      brightBlue: '#8aadf4', brightMagenta: '#f5bde6', brightCyan: '#8bd5ca', brightWhite: '#a5adcb'
    }
  },
  {
    id: 'catppuccin-frappe',
    name: 'Catppuccin Frappe',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#303446', foreground: '#c6d0f5', cursor: '#f2d5cf', cursorAccent: '#303446',
      selectionBackground: 'rgba(140, 170, 238, 0.25)',
      black: '#51576d', red: '#e78284', green: '#a6d189', yellow: '#e5c890',
      blue: '#8caaee', magenta: '#f4b8e4', cyan: '#81c8be', white: '#b5bfe2',
      brightBlack: '#626880', brightRed: '#e78284', brightGreen: '#a6d189', brightYellow: '#e5c890',
      brightBlue: '#8caaee', brightMagenta: '#f4b8e4', brightCyan: '#81c8be', brightWhite: '#a5adce'
    }
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#eff1f5', foreground: '#3c3f58', cursor: '#dc8a78', cursorAccent: '#eff1f5',
      selectionBackground: 'rgba(30, 102, 245, 0.18)',
      black: '#3c3f58', red: '#c00d34', green: '#257322', yellow: '#8a5508',
      blue: '#1853cc', magenta: '#8839ef', cyan: '#0e6d74', white: '#52566e',
      brightBlack: '#5c607a', brightRed: '#d20f39', brightGreen: '#216b20', brightYellow: '#945c09',
      brightBlue: '#1e54cf', brightMagenta: '#9838b5', brightCyan: '#0b7178', brightWhite: '#2e3147'
    }
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26',
      selectionBackground: 'rgba(51, 70, 124, 0.65)',
      black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
      blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
      brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68',
      brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5'
    }
  },
  {
    id: 'tokyo-night-storm',
    name: 'Tokyo Night Storm',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#24283b', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#24283b',
      selectionBackground: 'rgba(54, 74, 130, 0.65)',
      black: '#1d202f', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
      blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
      brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68',
      brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5'
    }
  },
  {
    id: 'tokyo-night-day',
    name: 'Tokyo Night Day',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#e1e2e7', foreground: '#283457', cursor: '#283457', cursorAccent: '#e1e2e7',
      selectionBackground: 'rgba(40, 52, 87, 0.18)',
      black: '#283457', red: '#b81845', green: '#3c631c', yellow: '#785317',
      blue: '#1f55b8', magenta: '#6d35bd', cyan: '#005e80', white: '#485378',
      brightBlack: '#515c7f', brightRed: '#b21644', brightGreen: '#355c18', brightYellow: '#7d5616',
      brightBlue: '#1a4fb0', brightMagenta: '#7838cc', brightCyan: '#006285', brightWhite: '#1f2947'
    }
  },
  {
    id: 'rose-pine',
    name: 'Rose Pine',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#191724', foreground: '#e0def4', cursor: '#524f67', cursorAccent: '#e0def4',
      selectionBackground: 'rgba(64, 61, 82, 0.7)',
      black: '#26233a', red: '#eb6f92', green: '#31748f', yellow: '#f6c177',
      blue: '#9ccfd8', magenta: '#c4a7e7', cyan: '#ebbcba', white: '#e0def4',
      brightBlack: '#6e6a86', brightRed: '#eb6f92', brightGreen: '#569fba', brightYellow: '#f6c177',
      brightBlue: '#9ccfd8', brightMagenta: '#c4a7e7', brightCyan: '#ebbcba', brightWhite: '#e0def4'
    }
  },
  {
    id: 'rose-pine-dawn',
    name: 'Rose Pine Dawn',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#faf4ed', foreground: '#3f3a5c', cursor: '#575279', cursorAccent: '#faf4ed',
      selectionBackground: 'rgba(144, 122, 169, 0.22)',
      black: '#3f3a5c', red: '#a33b56', green: '#1e667e', yellow: '#8f570d',
      blue: '#2b6d7a', magenta: '#734b96', cyan: '#9e4444', white: '#575279',
      brightBlack: '#635e7c', brightRed: '#b33e5c', brightGreen: '#1c6b82', brightYellow: '#965c0e',
      brightBlue: '#276878', brightMagenta: '#7e52a3', brightCyan: '#a84747', brightWhite: '#342f4f'
    }
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828',
      selectionBackground: 'rgba(102, 92, 84, 0.65)',
      black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921',
      blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#a89984',
      brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f',
      brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2'
    }
  },
  {
    id: 'gruvbox-light',
    name: 'Gruvbox Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#fbf1c7', foreground: '#3c3836', cursor: '#3c3836', cursorAccent: '#fbf1c7',
      selectionBackground: 'rgba(189, 174, 147, 0.5)',
      black: '#282828', red: '#b31c15', green: '#5c620b', yellow: '#885808',
      blue: '#24686b', magenta: '#8f3f71', cyan: '#3a704c', white: '#5a5149',
      brightBlack: '#645a50', brightRed: '#9d0006', brightGreen: '#595e0a', brightYellow: '#8c580a',
      brightBlue: '#076678', brightMagenta: '#873869', brightCyan: '#376b4a', brightWhite: '#282828'
    }
  },
  {
    id: 'nord',
    name: 'Nord',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440',
      selectionBackground: 'rgba(76, 86, 106, 0.65)',
      black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b',
      blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
      brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4'
    }
  },
  {
    id: 'dracula',
    name: 'Dracula',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36',
      selectionBackground: 'rgba(68, 71, 90, 0.75)',
      black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c',
      blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
      brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5',
      brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff'
    }
  },
  {
    id: 'one-dark',
    name: 'One Half Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#282c34', foreground: '#dcdfe4', cursor: '#a3b3cc', cursorAccent: '#282c34',
      selectionBackground: 'rgba(71, 78, 93, 0.75)',
      black: '#282c34', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
      blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#dcdfe4',
      brightBlack: '#5a6374', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#e5c07b',
      brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#dcdfe4'
    }
  },
  {
    id: 'one-light',
    name: 'One Half Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#fafafa', foreground: '#2c2e36', cursor: '#383a42', cursorAccent: '#fafafa',
      selectionBackground: 'rgba(191, 206, 238, 0.6)',
      black: '#2c2e36', red: '#bf3226', green: '#2d752c', yellow: '#8a5c00',
      blue: '#016794', magenta: '#8e1f8c', cyan: '#067185', white: '#4f525d',
      brightBlack: '#595c68', brightRed: '#c8382c', brightGreen: '#2f7a2e', brightYellow: '#916200',
      brightBlue: '#026b99', brightMagenta: '#992296', brightCyan: '#08758a', brightWhite: '#23252c'
    }
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#002b36', foreground: '#839496', cursor: '#93a1a1', cursorAccent: '#002b36',
      selectionBackground: 'rgba(7, 54, 66, 0.85)',
      black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900',
      blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
      brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
      brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3'
    }
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#fdf6e3', foreground: '#3d5159', cursor: '#3d5159', cursorAccent: '#fdf6e3',
      selectionBackground: 'rgba(238, 232, 213, 0.85)',
      black: '#073642', red: '#c22724', green: '#5a6b00', yellow: '#856200',
      blue: '#1b6ba3', magenta: '#b3246a', cyan: '#17726b', white: '#52656d',
      brightBlack: '#586b73', brightRed: '#b33d0e', brightGreen: '#4b6067', brightYellow: '#55686f',
      brightBlue: '#176499', brightMagenta: '#585cb3', brightCyan: '#146e68', brightWhite: '#293d45'
    }
  },
  {
    id: 'kanagawa',
    name: 'Kanagawa',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#1f1f28', foreground: '#dcd7ba', cursor: '#c8c093', cursorAccent: '#1f1f28',
      selectionBackground: 'rgba(45, 79, 103, 0.7)',
      black: '#090618', red: '#c34043', green: '#76946a', yellow: '#c0a36e',
      blue: '#7e9cd8', magenta: '#957fb8', cyan: '#6a9589', white: '#c8c093',
      brightBlack: '#727169', brightRed: '#e82424', brightGreen: '#98bb6c', brightYellow: '#e6c384',
      brightBlue: '#7fb4ca', brightMagenta: '#938aa9', brightCyan: '#7aa89f', brightWhite: '#dcd7ba'
    }
  },
  {
    id: 'everforest-dark',
    name: 'Everforest Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#2d353b', foreground: '#d3c6aa', cursor: '#d3c6aa', cursorAccent: '#2d353b',
      selectionBackground: 'rgba(84, 58, 72, 0.7)',
      black: '#475258', red: '#e67e80', green: '#a7c080', yellow: '#dbbc7f',
      blue: '#7fbbb3', magenta: '#d699b6', cyan: '#83c092', white: '#d3c6aa',
      brightBlack: '#7a8478', brightRed: '#e67e80', brightGreen: '#a7c080', brightYellow: '#dbbc7f',
      brightBlue: '#7fbbb3', brightMagenta: '#d699b6', brightCyan: '#83c092', brightWhite: '#d3c6aa'
    }
  },
  {
    id: 'github-dark',
    name: 'GitHub Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#0d1117', foreground: '#e6edf3', cursor: '#2f81f7', cursorAccent: '#0d1117',
      selectionBackground: 'rgba(56, 139, 253, 0.3)',
      black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922',
      blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
      brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341',
      brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#f0f6fc'
    }
  },
  {
    id: 'github-light',
    name: 'GitHub Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#ffffff', foreground: '#1f2328', cursor: '#0969da', cursorAccent: '#ffffff',
      selectionBackground: 'rgba(9, 105, 218, 0.18)',
      black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#7d4e00',
      blue: '#0969da', magenta: '#7946d6', cyan: '#167077', white: '#57606a',
      brightBlack: '#59636e', brightRed: '#a40e26', brightGreen: '#1a7834', brightYellow: '#633c01',
      brightBlue: '#0550ae', brightMagenta: '#6639ba', brightCyan: '#15747d', brightWhite: '#24292f'
    }
  },
  {
    id: 'campbell',
    name: 'Campbell (Windows)',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#0c0c0c', foreground: '#cccccc', cursor: '#ffffff', cursorAccent: '#0c0c0c',
      selectionBackground: 'rgba(255, 255, 255, 0.25)',
      black: '#0c0c0c', red: '#c50f1f', green: '#13a10e', yellow: '#c19c00',
      blue: '#0037da', magenta: '#881798', cyan: '#3a96dd', white: '#cccccc',
      brightBlack: '#767676', brightRed: '#e74856', brightGreen: '#16c60c', brightYellow: '#f9f1a5',
      brightBlue: '#3b78ff', brightMagenta: '#b4009e', brightCyan: '#61d6d6', brightWhite: '#f2f2f2'
    }
  }
]

export function defaultSchemeForShell(shellKind?: string): string {
  switch ((shellKind ?? '').trim().toLowerCase()) {
    case 'pwsh':
    case 'powershell':
      return 'shell-powershell'
    case 'cmd':
      return 'shell-cmd'
    case 'bash':
    case 'git-bash':
    case 'sh':
      return 'shell-gitbash'
    case 'wsl':
      return 'shell-wsl'
    case 'zsh':
    case 'fish':
    case 'nu':
      return 'shell-zsh'
    default:
      return 'byndery'
  }
}

export function defaultCursorForShell(shellKind?: string): 'bar' | 'block' | 'underline' {
  switch ((shellKind ?? '').trim().toLowerCase()) {
    case 'cmd':
      return 'underline'
    case 'wsl':
    case 'bash':
    case 'git-bash':
    case 'sh':
      return 'block'
    case 'pwsh':
    case 'powershell':
    case 'zsh':
    case 'fish':
    case 'nu':
    default:
      return 'bar'
  }
}

export function allSchemes(custom?: Record<string, ColorScheme>): ColorScheme[] {
  const map = new Map<string, ColorScheme>()
  for (const s of BUILTIN_SCHEMES) map.set(s.id, s)
  if (custom) {
    for (const [id, s] of Object.entries(custom)) {
      if (s && s.palette) map.set(id, { ...s, id, builtIn: false })
    }
  }
  return [...map.values()]
}

export function resolveSchemePalette(
  schemeId: string,
  dark: boolean,
  customSchemes?: Record<string, ColorScheme>,
  overrides?: Partial<TerminalPalette>
): TerminalPalette {
  const list = allSchemes(customSchemes)
  const found = list.find((s) => s.id === schemeId)
    ?? list.find((s) => s.name.toLowerCase() === schemeId.toLowerCase())
    ?? BUILTIN_SCHEMES[0]
  const base = found.appearance === 'adaptive' && !dark && found.lightPalette
    ? found.lightPalette
    : found.palette
  if (!overrides || !Object.keys(overrides).length) return { ...base }
  const merged = { ...base }
  for (const k of PALETTE_KEYS) {
    const v = overrides[k]
    if (typeof v === 'string' && v.trim()) merged[k] = v.trim()
  }
  return merged
}

/** Parse #RGB / #RGBA / #RRGGBB / #RRGGBBAA into [r, g, b] 0..255 (alpha stripped). */
export function parseHexColor(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(hex.trim())
  if (!m) return null
  const s = m[1]
  if (s.length === 3 || s.length === 4) {
    return [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16)]
  }
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
}

export function relativeLuminance(hex: string): number | null {
  const rgb = parseHexColor(hex)
  if (!rgb) return null
  const toLin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2])
}

/** WCAG 2.1 contrast ratio between two hex colors (1..21). */
export function contrastRatio(fg: string, bg: string): number | null {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  if (l1 == null || l2 == null) return null
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

export function isLightHex(hex: string): boolean {
  const l = relativeLuminance(hex)
  return l != null && l > 0.35
}

export function slugifySchemeId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'custom-scheme'
}

/** Import a Windows Terminal JSON scheme object (or array of schemes). */
export function importWindowsTerminalSchemes(raw: unknown): ColorScheme[] {
  const items = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).schemes) ? (raw as Record<string, unknown>).schemes as unknown[] : [raw])
  const out: ColorScheme[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const str = (k: string, fallback: string) => (typeof o[k] === 'string' && o[k] ? (o[k] as string) : fallback)
    const name = str('name', '')
    if (!name || typeof o.background !== 'string' || typeof o.foreground !== 'string') continue
    const bg = o.background
    const fg = o.foreground
    const palette: TerminalPalette = {
      background: bg,
      foreground: fg,
      cursor: str('cursorColor', fg),
      cursorAccent: bg,
      selectionBackground: str('selectionBackground', 'rgba(128, 160, 255, 0.3)'),
      black: str('black', '#000000'),
      red: str('red', '#cc0000'),
      green: str('green', '#00cc00'),
      yellow: str('yellow', '#cccc00'),
      blue: str('blue', '#0000cc'),
      magenta: str('purple', str('magenta', '#cc00cc')),
      cyan: str('cyan', '#00cccc'),
      white: str('white', '#cccccc'),
      brightBlack: str('brightBlack', '#555555'),
      brightRed: str('brightRed', '#ff5555'),
      brightGreen: str('brightGreen', '#55ff55'),
      brightYellow: str('brightYellow', '#ffff55'),
      brightBlue: str('brightBlue', '#5555ff'),
      brightMagenta: str('brightPurple', str('brightMagenta', '#ff55ff')),
      brightCyan: str('brightCyan', '#55ffff'),
      brightWhite: str('brightWhite', '#ffffff')
    }
    out.push({
      id: slugifySchemeId(name),
      name,
      appearance: isLightHex(bg) ? 'light' : 'dark',
      builtIn: false,
      palette
    })
  }
  return out
}

export function exportWindowsTerminalScheme(scheme: ColorScheme): Record<string, string> {
  const p = scheme.palette
  return {
    name: scheme.name,
    background: p.background,
    foreground: p.foreground,
    cursorColor: p.cursor,
    selectionBackground: p.selectionBackground,
    black: p.black,
    red: p.red,
    green: p.green,
    yellow: p.yellow,
    blue: p.blue,
    purple: p.magenta,
    cyan: p.cyan,
    white: p.white,
    brightBlack: p.brightBlack,
    brightRed: p.brightRed,
    brightGreen: p.brightGreen,
    brightYellow: p.brightYellow,
    brightBlue: p.brightBlue,
    brightPurple: p.brightMagenta,
    brightCyan: p.brightCyan,
    brightWhite: p.brightWhite
  }
}

/** Import Ghostty theme text (`palette = 0=#...`, `background = #...`, etc.). */
export function importGhosttyScheme(text: string, name: string): ColorScheme | null {
  const base: TerminalPalette = { ...BYNDERY_DARK }
  let hits = 0
  const ansiMap = ANSI_KEYS
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#[^0-9a-fA-F].*$/, '').trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key === 'palette') {
      const m = /^(\d+)\s*=\s*(#[0-9a-fA-F]{6})/.exec(val)
      if (m) {
        const idx = Number(m[1])
        if (idx >= 0 && idx < 16) {
          base[ansiMap[idx]] = m[2]
          hits++
        }
      }
    } else if (key === 'background' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.background = val; hits++ }
    else if (key === 'foreground' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.foreground = val; hits++ }
    else if (key === 'cursor-color' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.cursor = val; hits++ }
    else if (key === 'cursor-text' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.cursorAccent = val; hits++ }
    else if (key === 'selection-background' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.selectionBackground = val; hits++ }
  }
  if (hits < 3) return null
  return {
    id: slugifySchemeId(name),
    name,
    appearance: isLightHex(base.background) ? 'light' : 'dark',
    builtIn: false,
    palette: base
  }
}

/** Import an iTerm2 `.itermcolors` XML plist file. */
export function importItermColors(xml: string, name: string): ColorScheme | null {
  const base: TerminalPalette = { ...BYNDERY_DARK }
  const keyMap: Record<string, keyof TerminalPalette> = {
    'Background Color': 'background',
    'Foreground Color': 'foreground',
    'Cursor Color': 'cursor',
    'Cursor Text Color': 'cursorAccent',
    'Selection Color': 'selectionBackground',
    'Ansi 0 Color': 'black', 'Ansi 1 Color': 'red', 'Ansi 2 Color': 'green', 'Ansi 3 Color': 'yellow',
    'Ansi 4 Color': 'blue', 'Ansi 5 Color': 'magenta', 'Ansi 6 Color': 'cyan', 'Ansi 7 Color': 'white',
    'Ansi 8 Color': 'brightBlack', 'Ansi 9 Color': 'brightRed', 'Ansi 10 Color': 'brightGreen', 'Ansi 11 Color': 'brightYellow',
    'Ansi 12 Color': 'brightBlue', 'Ansi 13 Color': 'brightMagenta', 'Ansi 14 Color': 'brightCyan', 'Ansi 15 Color': 'brightWhite'
  }
  const blockRe = /<key>([^<]+)<\/key>\s*<dict>([\s\S]*?)<\/dict>/g
  let hits = 0
  let m: RegExpExecArray | null
  while ((m = blockRe.exec(xml))) {
    const target = keyMap[m[1].trim()]
    if (!target) continue
    const body = m[2]
    const comp = (c: string) => {
      const r = new RegExp(`<key>${c} Component</key>\\s*<real>([^<]+)</real>`).exec(body)
      return r ? Math.max(0, Math.min(255, Math.round(parseFloat(r[1]) * 255))) : null
    }
    const r = comp('Red')
    const g = comp('Green')
    const b = comp('Blue')
    if (r == null || g == null || b == null) continue
    const hex = `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`
    base[target] = hex
    hits++
  }
  if (hits < 3) return null
  return {
    id: slugifySchemeId(name),
    name,
    appearance: isLightHex(base.background) ? 'light' : 'dark',
    builtIn: false,
    palette: base
  }
}
