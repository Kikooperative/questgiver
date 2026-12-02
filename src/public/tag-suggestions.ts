function setupTagSuggestions(
  input: HTMLInputElement,
  options: { single?: boolean; selected?: () => string[] } = {},
) {
  if (input.parentElement?.classList.contains("tag-input-wrapper")) return;
  const wrapper = document.createElement("div");
  wrapper.className = "tag-input-wrapper";
  input.before(wrapper);
  wrapper.append(input);
  const container = document.createElement("div");
  container.className = "tag-suggestions hidden";
  wrapper.append(container);
  let sequence = 0;

  async function update() {
    const parts = options.single ? [input.value] : input.value.split(",");
    const prefix = (parts.pop() || "").trim();
    const selected = [...(options.selected?.() || []), ...parts]
      .map((tag) => tag.trim())
      .filter(Boolean);
    const currentSequence = ++sequence;
    if (!prefix && !selected.length) {
      container.classList.add("hidden");
      return;
    }

    try {
      const params = new URLSearchParams({
        prefix,
        selected: selected.join(","),
      });
      const response = await fetch(`/api/tags/suggestions?${params}`);
      if (!response.ok) throw new Error("Could not load suggestions");
      const data = await response.json();
      if (currentSequence !== sequence || document.activeElement !== input)
        return;
      const seen = new Set(selected.map((tag) => tag.toLowerCase()));
      const suggestions = [
        ...(data.popular || []),
        ...(data.related || []),
      ].filter((tag: unknown): tag is string => {
        if (typeof tag !== "string" || seen.has(tag.toLowerCase()))
          return false;
        seen.add(tag.toLowerCase());
        return true;
      });
      container.replaceChildren();
      for (const tag of suggestions) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "tag-suggestion";
        button.textContent = tag;
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => {
          input.value = options.single
            ? tag
            : [...parts.map((part) => part.trim()).filter(Boolean), tag].join(
                ", ",
              );
          sequence++;
          container.classList.add("hidden");
          input.focus();
        });
        container.append(button);
      }
      container.classList.toggle("hidden", !suggestions.length);
    } catch {
      if (currentSequence === sequence) container.classList.add("hidden");
    }
  }

  input.addEventListener("input", update);
  input.addEventListener("focus", update);
  wrapper.addEventListener("focusout", () => {
    window.setTimeout(() => {
      if (!wrapper.contains(document.activeElement)) {
        sequence++;
        container.classList.add("hidden");
      }
    }, 120);
  });
}
