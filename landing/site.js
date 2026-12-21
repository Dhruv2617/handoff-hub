/* feedback form link: paste the Google Form URL here. Until then the button opens GitHub issues. */
var FORM_URL = "https://docs.google.com/forms/d/e/1FAIpQLSfMhFIN_sLofH2Jf9qaHbPruTUJ4pAYTXxQ3HoaMhiKoWD9Fw/viewform";
document.querySelectorAll("[data-feedback]").forEach(function(a){
  a.href = FORM_URL || "https://github.com/Dhruv2617/handoff-hub/issues/new";
  a.target = "_blank"; a.rel = "noopener";
});
document.querySelectorAll(".copy").forEach(function(b){b.addEventListener("click",async function(){
  try{await navigator.clipboard.writeText(b.dataset.copy);var t=b.textContent;b.textContent="Copied ✓";setTimeout(function(){b.textContent=t},1600)}catch(e){b.textContent="Select & copy"}
})});
var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add("in");io.unobserve(e.target)}})},{threshold:.12});
document.querySelectorAll(".reveal,.video,.fx").forEach(function(el){io.observe(el)});
