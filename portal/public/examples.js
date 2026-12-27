for (const group of document.querySelectorAll(".code-examples")) {
  const selector = group.querySelector(".language-selector");
  const buttons = selector.querySelectorAll("button");

  function select(button) {
    for (const option of buttons) {
      const selected = option === button;
      option.setAttribute("aria-pressed", String(selected));
      document.getElementById(option.getAttribute("aria-controls")).hidden = !selected;
    }
  }

  for (const button of buttons) {
    button.addEventListener("click", () => select(button));
  }
  select(buttons[0]);
  selector.hidden = false;
}
