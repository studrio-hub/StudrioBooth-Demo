document.documentElement.classList.add("js");
const A = "assets/designs/webpage/";
/* ADD MORE ADS HERE: one object per slide. Dots and controls update by themselves. */
const SLIDES = [
  { text: "Take your photos for as low as ₱50", images: ["2x6_Frame.png", "4x6_Frame.png"] },
  { text: "Turn your print into a keychain ₱75", images: ["2x6_Keychain.png", "4x6_Keychain.png"] },
  { text: "Flip through 30 pages of you ₱150", images: ["Flipbook.png"] }
];
const $ = id => document.getElementById(id);
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

/* Hero carousel: auto-plays, swipes, and the dots jump to a slide. */
$("track").innerHTML = SLIDES.map(s => `<div class="slide">
  <div class="copy"><h1>${s.text}</h1><a class="btn fill" href="#prices">See prices</a> <a class="btn" href="#guide">How it works</a></div>
  <div class="art">${s.images.map(f => `<img src="${A + f}" alt="">`).join("")}</div></div>`).join("");
$("dots").innerHTML = SLIDES.map((_, k) => `<button class="dot" aria-label="Show slide ${k + 1}"></button>`).join("");
const slides = [...$("track").children], dots = [...$("dots").children];
let i = 0, hold = false, timer, startX = null;
function go(n) {
  i = (n + slides.length) % slides.length;
  slides.forEach((s, k) => { s.inert = k !== i; s.classList.toggle("active", k === i); });
  dots.forEach((d, k) => { d.setAttribute("aria-current", k === i); d.classList.remove("running"); });
  clearTimeout(timer);
  if (hold || still) return;
  void dots[i].offsetWidth;                 // restart the fill animation
  dots[i].classList.add("running");
  timer = setTimeout(() => go(i + 1), 5000);
}
dots.forEach((d, k) => d.onclick = () => go(k));
const slider = document.querySelector(".slider");
slider.onmouseenter = () => { hold = true; go(i); };
slider.onmouseleave = () => { hold = false; go(i); };
slider.ontouchstart = e => startX = e.touches[0].clientX;
slider.ontouchend = e => { const dx = e.changedTouches[0].clientX - startX; if (Math.abs(dx) > 40) go(i + (dx < 0 ? 1 : -1)); };
go(0);

/* Straight moving line */
$("band").innerHTML = "<span>Strike a pose</span><i>|</i><span>Studrio Booth</span><i>|</i><span>No retake, just you</span><i>|</i>".repeat(6);

const STEPS = [
  "Enter the queue code from your ticket", "Choose a design and press Next", "Take your photos within 150 seconds",
  "Pick your favorite photos and press Next", "Get your prints at the counter and scan the QR code", "View and save your photos in the digital gallery"
];
$("steps").innerHTML = STEPS.map((t, k) => `<li><img src="${A}Guide_${k + 1}.png" alt="Step ${k + 1}: ${t}" loading="lazy"></li>`).join("");

/* Mobile carousels: one dot per card, following the swipe. */
document.querySelectorAll(".swipe").forEach(row => {
  const dots = document.createElement("div");
  dots.className = "swipe-dots";
  const cards = [...row.children];
  const centre = c => c.offsetLeft - cards[0].offsetLeft;
  cards.forEach((c, k) => {
    const d = document.createElement("button");
    d.className = "dot";
    d.setAttribute("aria-label", `Show card ${k + 1}`);
    d.setAttribute("aria-current", k === 0);
    d.onclick = () => row.scrollTo({ left: centre(c), behavior: "smooth" });
    c.addEventListener("click", d.onclick);
    dots.append(d);
  });
  row.after(dots);
  row.addEventListener("scroll", () => {
    let best = 0;
    cards.forEach((c, k) => { if (Math.abs(centre(c) - row.scrollLeft) < Math.abs(centre(cards[best]) - row.scrollLeft)) best = k; });
    [...dots.children].forEach((d, k) => d.setAttribute("aria-current", k === best));
  }, { passive: true });
});

/* Sections and cards animate in as they are scrolled (or swiped) into view. */
document.querySelectorAll(".reveal").forEach(el => el.style.setProperty("--d", `${([...el.parentElement.children].indexOf(el) % 4) * 0.1}s`));
const watcher = new IntersectionObserver(entries => entries.forEach(e => {
  if (e.isIntersecting) { e.target.classList.add("in"); watcher.unobserve(e.target); }
}), { threshold: 0.08 });
document.querySelectorAll(".reveal").forEach(el => watcher.observe(el));

/* How It Works: endless loop. A copy of the cards sits on each side of the real set;
   once scrolling stops on a copy, jump by exactly one set to the identical real card. */
(() => {
  const row = $("steps"), real = [...row.children], n = real.length;
  const copy = li => { const x = li.cloneNode(true); x.setAttribute("aria-hidden", "true"); return x; };
  row.prepend(...real.map(copy));
  row.append(...real.map(copy));
  const all = [...row.children];
  const at = k => all[k].offsetLeft - all[0].offsetLeft;
  const nearest = () => all.reduce((best, _, k) => Math.abs(at(k) - row.scrollLeft) < Math.abs(at(best) - row.scrollLeft) ? k : best, 0);
  const to = k => row.scrollTo({ left: at(k), behavior: still ? "auto" : "smooth" });
  const dots = document.createElement("div");
  dots.className = "swipe-dots always";
  real.forEach((_, k) => {
    const d = document.createElement("button");
    d.className = "dot";
    d.setAttribute("aria-label", `Show step ${k + 1}`);
    d.onclick = () => {                      // go to the closest copy of that step
      const here = nearest();
      to([k, k + n, k + 2 * n].reduce((a, b) => Math.abs(b - here) < Math.abs(a - here) ? b : a));
    };
    dots.append(d);
  });
  row.after(dots);
  all.forEach((li, k) => li.onclick = () => to(k));
  const mark = () => [...dots.children].forEach((d, k) => d.setAttribute("aria-current", k === nearest() % n));
  let current = n, settle;
  const centre = () => { row.scrollLeft = at(current); mark(); };
  row.addEventListener("scroll", () => {
    mark();
    clearTimeout(settle);
    settle = setTimeout(() => {
      current = n + (nearest() % n);
      if (nearest() !== current) row.scrollLeft = at(current);
    }, 140);
  }, { passive: true });
  addEventListener("resize", centre);
  centre();
})();

/* Wrap the How It Works row so the edge blur can sit on top of it. */
(() => {
  const row = $("steps"), box = document.createElement("div");
  box.className = "blur-box";
  row.before(box);
  box.append(row);
})();
