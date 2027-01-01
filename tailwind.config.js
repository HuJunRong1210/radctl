/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: "#0b0f1a",
          900: "#101625",
          850: "#151d30",
          800: "#1b2439",
          700: "#273350",
          600: "#3a4a70",
        },
        // 统一深色表面：替代散落的硬编码十六进制
        surface: {
          DEFAULT: "#070b12", // 输入框 / 浅层面板
          panel: "#0a0e18", // 卡片内嵌区
          popover: "#0c1220", // 弹层 / 下拉菜单
        },
        accent: "#6f9bff",
        ok: "#34d399",
        warn: "#fbbf24",
        err: "#f87171",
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
