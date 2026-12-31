import common from './common.ts'
import workbench from './workbench.ts'
import explorer from './explorer.ts'
import terminal from './terminal.ts'
import git from './git.ts'
import editor from './editor.ts'
import modes from './modes.ts'
import settings from './settings.ts'
import type { Catalog } from '../runtime.ts'

const catalog: Catalog = {
  ...common,
  ...workbench,
  ...explorer,
  ...terminal,
  ...git,
  ...editor,
  ...modes,
  ...settings
}

export default catalog
