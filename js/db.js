// Database layer using Dexie.js (IndexedDB wrapper)

const db = new Dexie('NewsletterCurator');

db.version(1).stores({
  boards: 'id, name, createdAt, updatedAt',
  links: 'id, boardId, url, sortOrder, createdAt, updatedAt',
  summaries: 'id, linkId, boardId, generatedAt'
});

// Versione 2: archivio dei tag con il colore fisso di ciascuno (vedi js/tags.js)
db.version(2).stores({
  boards: 'id, name, createdAt, updatedAt',
  links: 'id, boardId, url, sortOrder, createdAt, updatedAt',
  summaries: 'id, linkId, boardId, generatedAt',
  tags: 'name'
});

// === Board Operations ===

function generateId() {
  return crypto.randomUUID ? crypto.randomUUID() :
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
}

// Ordine delle board in Home: quello scelto a mano (sortOrder), se c'è.
// Una board senza sortOrder sta in testa, la più recente per prima.
function compareBoards(a, b) {
  const ao = typeof a.sortOrder === 'number' ? a.sortOrder : -Infinity;
  const bo = typeof b.sortOrder === 'number' ? b.sortOrder : -Infinity;
  if (ao !== bo) return ao < bo ? -1 : 1;
  return b.createdAt - a.createdAt;
}

async function createBoard(name) {
  const now = Date.now();
  const board = {
    id: generateId(),
    name: name.trim(),
    createdAt: now,
    updatedAt: now
  };
  // Una board nuova va in testa anche quando l'ordine è stato cambiato a mano
  const orders = (await db.boards.toArray())
    .map(b => b.sortOrder)
    .filter(o => typeof o === 'number');
  if (orders.length > 0) board.sortOrder = Math.min(...orders) - 1;
  await db.boards.add(board);
  return board;
}

async function getAllBoards() {
  const boards = await db.boards.toArray();
  boards.sort(compareBoards);
  // Attach link count to each board
  for (const board of boards) {
    board.linkCount = await db.links.where('boardId').equals(board.id).count();
  }
  return boards;
}

async function getBoard(id) {
  return db.boards.get(id);
}

// Salva l'ordine delle board dopo un trascinamento in Home
async function updateBoardSortOrders(orderedIds) {
  await db.transaction('rw', db.boards, async () => {
    for (let i = 0; i < orderedIds.length; i++) {
      await db.boards.update(orderedIds[i], { sortOrder: i });
    }
  });
}

async function renameBoard(id, newName) {
  await db.boards.update(id, { name: newName.trim(), updatedAt: Date.now() });
}

async function deleteBoard(id) {
  // Delete all links and summaries in this board
  await db.links.where('boardId').equals(id).delete();
  await db.summaries.where('boardId').equals(id).delete();
  await db.boards.delete(id);
}

// === Link Operations ===

async function addLink(boardId, url, title, domain) {
  const now = Date.now();
  // New links go to the top (lowest sortOrder)
  const links = await db.links.where('boardId').equals(boardId).toArray();
  const minOrder = links.length > 0 ? Math.min(...links.map(l => l.sortOrder || 0)) : 1;

  const link = {
    id: generateId(),
    boardId,
    url,
    title: title || domain,
    domain,
    thumbnailUrl: null,
    sortOrder: minOrder - 1,
    createdAt: now,
    updatedAt: now
  };
  await db.links.add(link);
  return link;
}

async function getBoardLinks(boardId) {
  const links = await db.links.where('boardId').equals(boardId).toArray();
  links.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  return links;
}

async function updateLinkSortOrders(orderedIds) {
  const updates = orderedIds.map((id, index) =>
    db.links.update(id, { sortOrder: index, updatedAt: Date.now() })
  );
  await Promise.all(updates);
}

async function deleteLinks(ids) {
  await db.links.bulkDelete(ids);
  // Also delete associated summaries
  for (const id of ids) {
    await db.summaries.where('linkId').equals(id).delete();
  }
}

async function moveLinks(ids, targetBoardId) {
  const now = Date.now();
  await carryTagOrder(ids, targetBoardId);
  const targetLinks = await db.links.where('boardId').equals(targetBoardId).toArray();
  // I link spostati vanno in testa alla board di destinazione, nell'ordine che avevano all'origine
  const minOrder = targetLinks.length > 0 ? Math.min(...targetLinks.map(l => l.sortOrder || 0)) : 0;
  const originals = (await db.links.bulkGet(ids)).filter(Boolean);
  originals.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  let order = minOrder - originals.length;

  for (const original of originals) {
    await db.links.update(original.id, { boardId: targetBoardId, sortOrder: order++, updatedAt: now });
    // Also move associated summaries
    await db.summaries.where('linkId').equals(original.id).modify({ boardId: targetBoardId });
  }
}

async function copyLinks(ids, targetBoardId) {
  const now = Date.now();
  await carryTagOrder(ids, targetBoardId);
  const targetLinks = await db.links.where('boardId').equals(targetBoardId).toArray();
  // I link copiati vanno in testa alla board di destinazione, nell'ordine che avevano all'origine
  const minOrder = targetLinks.length > 0 ? Math.min(...targetLinks.map(l => l.sortOrder || 0)) : 0;
  const originals = (await db.links.bulkGet(ids)).filter(Boolean);
  originals.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  let order = minOrder - originals.length;

  for (const original of originals) {
    const copy = {
      id: generateId(),
      boardId: targetBoardId,
      url: original.url,
      title: original.title,
      domain: original.domain,
      tag: original.tag,
      thumbnailUrl: original.thumbnailUrl,
      sortOrder: order++,
      createdAt: now,
      updatedAt: now
    };
    await db.links.add(copy);
  }
}

// === Summary Operations ===

async function saveSummary(linkId, boardId, content) {
  const existing = await db.summaries.where('linkId').equals(linkId).first();
  if (existing) {
    await db.summaries.update(existing.id, { content, generatedAt: Date.now() });
    return existing;
  }
  const summary = {
    id: generateId(),
    linkId,
    boardId,
    content,
    generatedAt: Date.now()
  };
  await db.summaries.add(summary);
  return summary;
}

async function getSummaryForLink(linkId) {
  return db.summaries.where('linkId').equals(linkId).first();
}

async function getBoardSummaries(boardId) {
  return db.summaries.where('boardId').equals(boardId).toArray();
}

// === Export/Import ===

async function exportAllData() {
  const boards = await db.boards.toArray();
  const links = await db.links.toArray();
  const summaries = await db.summaries.toArray();
  const tags = await db.tags.toArray();
  return { boards, links, summaries, tags, exportedAt: Date.now() };
}

async function importAllData(data) {
  await db.transaction('rw', db.boards, db.links, db.summaries, db.tags, async () => {
    await db.boards.clear();
    await db.links.clear();
    await db.summaries.clear();
    await db.tags.clear();
    if (data.boards) await db.boards.bulkAdd(data.boards);
    if (data.links) await db.links.bulkAdd(data.links);
    if (data.summaries) await db.summaries.bulkAdd(data.summaries);
    if (data.tags) await db.tags.bulkAdd(data.tags);
  });
  // I backup precedenti non hanno la tabella dei tag: i colori si ricostruiscono dai link
  await syncTagRecords();
}
