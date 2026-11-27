import { Component, type ReactNode } from 'react'

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (this.state.failed) return (
      <main className="app-loading" role="alert">
        <p>页面显示遇到问题，请重新加载。</p>
        <button type="button" className="button primary" onClick={() => location.reload()}>重新加载</button>
      </main>
    )
    return this.props.children
  }
}
