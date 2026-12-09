import { NAV_ITEMS } from '../data/demoData.mjs'
import Icon, { BrandMark } from './Icons.jsx'

function skipToContent(event) {
  event.preventDefault()
  document.getElementById('main-content')?.focus()
}

export default function AppShell({ routeId, paused, reduced, connection, onLogout, onToggleMotion, children }) {
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content" onClick={skipToContent}>Skip to content</a>
      <header className="app-header">
        <a className="brand" href="#/status" aria-label="Brainige dashboard home">
          <BrandMark />
          <span className="brand-name">Brainige</span>
          <span className="brand-scope">Local bot console</span>
        </a>
        <nav className="primary-nav" aria-label="Dashboard pages">
          <ul>
            {NAV_ITEMS.map((item) => (
              <li key={item.id}>
                <a href={`#/${item.id}`} aria-current={routeId === item.id ? 'page' : undefined}>
                  <Icon name={item.icon} size={17} />
                  <span>{item.label}</span>
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="header-actions">
          <span className="demo-badge connection-badge" role="status"><strong>{connection === 'live' ? 'Live' : connection === 'closed' ? 'Offline' : 'Connecting'}</strong><span>Local data</span></span>
          <span className="local-note"><Icon name="local" size={16} />Local only</span>
          <button className="logout-button" type="button" onClick={onLogout} aria-label="Log out and clear this tab’s dashboard session">
            <Icon name="logout" size={17} /><span>Log out</span>
          </button>
          <button className="motion-toggle" type="button" onClick={onToggleMotion} disabled={reduced} aria-label={reduced ? 'Background animation reduced by system preference' : paused ? 'Play background animation' : 'Pause background animation'}>
            <Icon name={paused || reduced ? 'play' : 'pause'} size={16} />
            <span>{reduced ? 'Reduced motion' : paused ? 'Play background' : 'Pause background'}</span>
          </button>
        </div>
      </header>
      {children}
    </div>
  )
}
