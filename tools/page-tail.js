JSON.stringify((() => {
  const text = String(document.body && document.body.innerText || "").replace(/\n{3,}/g, "\n\n");
  return {
    title: document.title,
    length: text.length,
    tail: text.slice(-4000),
    buttons: Array.from(document.querySelectorAll("button,[role=button]"))
      .filter((el) => el.checkVisibility ? el.checkVisibility({ checkVisibilityCSS: true }) : true)
      .slice(-20)
      .map((el) => String(el.getAttribute("aria-label") || el.innerText || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 80))
  };
})())
