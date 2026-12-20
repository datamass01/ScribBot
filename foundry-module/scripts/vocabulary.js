// Only names visible to the syncing client. Never send journal pages, descriptions or sheet data here.
export function worldVocabulary(game) {
  const groups = { scenes: [], spells: [], items: [], journals: [] };
  function add(group, doc) {
    if (!doc || doc.visible === false || doc.pack) return;
    const name = doc.name?.replace(/\s+/g, " ").trim();
    if (name && name.length <= 200) group.push(name);
  }
  function item(doc) {
    add(doc.type === "spell" ? groups.spells : groups.items, doc);
  }
  for (const scene of game.scenes?.contents ?? []) add(groups.scenes, scene);
  for (const entry of game.journal?.contents ?? []) add(groups.journals, entry);
  for (const doc of game.items?.contents ?? []) item(doc);
  for (const actor of game.actors?.contents ?? []) {
    if (actor.visible === false) continue;
    for (const doc of actor.items ?? []) item(doc);
  }
  for (const key of Object.keys(groups)) groups[key] = [...new Set(groups[key])].slice(0, 5000);
  return groups;
}
