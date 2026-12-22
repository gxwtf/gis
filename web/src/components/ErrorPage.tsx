interface Props {
  title: string;
  message: string;
  detail?: string;
  code?: string;
}

/**
 * 整页友好错误页（契约 v1.1 E-3）。
 * WebGL 不可用 / Viewer 构造抛错 / 初始化期脚本异常都会落到这里，绝不留黑屏。
 */
export function ErrorPage({ title, message, detail, code }: Props) {
  return (
    <div className="fatal" role="alert">
      <div className="fatal-card">
        <div className="fatal-ico" aria-hidden="true">
          <svg viewBox="0 0 48 48" width="44" height="44">
            <circle cx="24" cy="24" r="21" fill="none" stroke="rgba(140,200,255,.35)" strokeWidth="1.6" />
            <ellipse cx="24" cy="24" rx="10" ry="21" fill="none" stroke="rgba(140,200,255,.35)" strokeWidth="1.6" />
            <path d="M3.8 17h40.4M3.8 31h40.4" fill="none" stroke="rgba(140,200,255,.35)" strokeWidth="1.6" />
            <path d="M17 17l14 14M31 17 17 31" stroke="#ff8a7a" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
        </div>
        <h1>{title}</h1>
        <p className="fatal-msg">{message}</p>
        <button className="fatal-btn" onClick={() => window.location.reload()}>
          重试
        </button>
        <p className="fatal-tip">
          若多次重试仍失败，请检查网络后改用 Safari / Chrome 最新版打开。
        </p>
        {detail ? (
          <details className="fatal-detail">
            <summary>技术详情{code ? ` · ${code}` : ''}</summary>
            <pre>{detail.slice(0, 1600)}</pre>
          </details>
        ) : null}
      </div>
    </div>
  );
}
