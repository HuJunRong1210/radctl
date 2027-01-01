/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // 配色走 CSS 变量（见 src/index.css 的 [data-theme] 定义），支持双主题切换
        ink: {
          950: "rgb(var(--ink-950) / <alpha-value>)",
          900: "rgb(var(--ink-900) / <alpha-value>)",
          850: "rgb(var(--ink-850) / <alpha-value>)",
          800: "rgb(var(--ink-800) / <alpha-value>)",
          700: "rgb(var(--ink-700) / <alpha-value>)",
          600: "rgb(var(--ink-600) / <alpha-value>)",
        },
        surface: {
          DEFAULT: "rgb(var(--surface) / <alpha-value>)",
          panel: "rgb(var(--surface-panel) / <alpha-value>)",
          popover: "rgb(var(--surface-popover) / <alpha-value>)",
        },
        accent: "rgb(var(--accent) / <alpha-value>)",
        ok: "rgb(var(--ok) / <alpha-value>)",
        warn: "rgb(var(--warn) / <alpha-value>)",
        err: "rgb(var(--err) / <alpha-value>)",
      },
      fontSize: {
        // 统一字号档位：正文 xs、数值/标签 11px、微标签 10px
        micro: ["10px", { lineHeight: "1.4" }],
        label: ["11px", { lineHeight: "1.45" }],
        body: ["12px", { lineHeight: "1.5" }],
      },
      borderRadius: {
        card: "8px",
      },
      boxShadow: {
        popover: "0 12px 32px rgba(0, 0, 0, 0.7)",
      },
    },
  },
  plugins: [],
};
