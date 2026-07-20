function slugify(s) {
  return s.trim().replace(/\s+/g, "-").replace(/^-+|-+$/g, "");
}
module.exports = { slugify };
