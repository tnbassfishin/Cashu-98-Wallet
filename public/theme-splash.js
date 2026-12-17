(function () {
  try {
    var rawTheme = window.localStorage.getItem("cashu.theme");
    var theme = rawTheme
      ? String(rawTheme).replace(/^__q_[a-z]+\|/i, "")
      : "win98";
    var bg = "#008080";
    if (theme !== "win98") {
      var raw = window.localStorage.getItem("cashu.darkMode");
      var isDark = true;
      if (raw != null) {
        var v = String(raw).replace(/^__q_[a-z]+\|/i, "");
        isDark = v === "1" || v === "true";
      }
      bg = isDark ? "#000000" : "#ffffff";
    }
    document.documentElement.style.backgroundColor = bg;
    document.documentElement.style.setProperty("--cashu-splash-bg", bg);
  } catch (e) {}
})();
