import './styles.css'
import { startOnlyOfficeBridge } from './bridge.ts'

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => startOnlyOfficeBridge(), { once: true })
} else {
  startOnlyOfficeBridge()
}
