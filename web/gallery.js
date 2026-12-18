const header = document.querySelector("header");
const links = [...document.querySelectorAll("nav a")];
const scenes = links.map((link) => document.querySelector(link.hash));

function indicateSection() {
  const top = header.getBoundingClientRect().bottom + 32;
  const atEnd =
    window.scrollY + window.innerHeight >=
    document.documentElement.scrollHeight - 2;
  const current = atEnd
    ? scenes.length - 1
    : scenes.findLastIndex((scene) => scene.getBoundingClientRect().top <= top);
  links.forEach((link, index) => {
    if (index === current) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  });
}
window.addEventListener("scroll", indicateSection, { passive: true });
window.addEventListener("resize", indicateSection);
indicateSection();
