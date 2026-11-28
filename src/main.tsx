import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

// App styles. The preview-only stylesheets (code theme, KaTeX) load with the
// markdown renderer chunk, see lib/markdown-renderer.ts.
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
