export function NotFoundPage() {
  return (
    <section className="placeholder-page container" role="alert">
      <h1>Page not found.</h1>
      <p>This dashboard link does not match any of the five demo screens.</p>
      <a className="button button--quiet" href="#/status">Open bot status</a>
    </section>
  )
}
