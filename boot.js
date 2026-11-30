import("./app.js?v=2026.11.30.1").catch(error => {
  const notice = document.getElementById("notice");
  notice.textContent = `Teleprompter could not start. Reload the complete app over HTTPS or localhost. ${error.message}`;
  notice.hidden = false;
  document.getElementById("app-version").textContent = "v2026.11.30.1 (could not load)";
});
