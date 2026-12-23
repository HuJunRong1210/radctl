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
        accent: "#6f9bff",
        ok: "#34d399",
        warn: "#fbbf24",
        err: "#f87171",
      },
    },
  },
  plugins: [],
};
