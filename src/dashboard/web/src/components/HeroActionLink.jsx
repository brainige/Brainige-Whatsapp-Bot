import Icon from './Icons.jsx'

export default function HeroActionLink({ href, children }) {
  return (
    <a className="button button--primary hero-action" href={href}>
      <span className="button-label">{children}</span>
      <span className="button-icon">
        <Icon name="arrow" size={17} />
      </span>
    </a>
  )
}