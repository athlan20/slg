const stage = document.querySelector(".stage"),
  fallback = document.querySelector("#fallback");
let local = location.protocol === "file:";
function play() {
  const player = document.createElement(local ? "video" : "iframe");
  player.title = "天下大势 · SLG 游戏宣传片";
  fallback.hidden = local;
  if (local) {
    player.controls = true;
    player.playsInline = true;
    player.poster = "realm-cover.jpg";
    player.src = "realm-v2.mp4";
  } else {
    player.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    player.allowFullscreen = true;
    player.referrerPolicy = "strict-origin-when-cross-origin";
    player.src =
      "https://www.youtube.com/embed/bt2rLyNgg2Y?autoplay=1&playsinline=1";
  }
  stage.replaceChildren(player);
  if (local) player.play().catch(() => {});
  if (
    stage.getBoundingClientRect().bottom > innerHeight ||
    stage.getBoundingClientRect().top < 0
  )
    stage.scrollIntoView({ block: "center" });
}
document.querySelector(".poster").onclick = () => play();
fallback.onclick = () => {
  local = true;
  play();
};
