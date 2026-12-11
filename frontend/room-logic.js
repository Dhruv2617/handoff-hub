// Pure helpers for the room page. UMD-style: works as a <script> (window.RoomLogic)
// and under node (require) so they can be unit-tested without a browser.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RoomLogic = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  var HOUSE_W = 1000;
  var PER_ROW = 4;
  var COL_GAP = 215;
  // Living area sits below the roof (roughly y 170..540 of the 560-high viewBox).
  var ROW_Y_ONE = 360;
  var ROW_Y_TWO = [290, 460];

  // Seat centres for `count` people: up to 4 per row, wrapping to a second row,
  // each row centred horizontally.
  function seatLayout(count) {
    var seats = [];
    var rows = Math.ceil(count / PER_ROW);
    for (var i = 0; i < count; i++) {
      var row = Math.floor(i / PER_ROW);
      var inRow = Math.min(PER_ROW, count - row * PER_ROW);
      var col = i - row * PER_ROW;
      var x = HOUSE_W / 2 + (col - (inRow - 1) / 2) * COL_GAP;
      var y = rows === 1 ? ROW_Y_ONE : ROW_Y_TWO[row];
      seats.push({ x: x, y: y });
    }
    return seats;
  }

  // Waypoints for a message bubble. Direct: sender -> recipient. Broadcast
  // (to === null): the sender's seat followed by every other seat; the caller
  // animates one bubble per target.
  function bubblePath(from, to, seats) {
    if (to) {
      return [from, to];
    }
    var path = [from];
    for (var i = 0; i < seats.length; i++) {
      if (seats[i] !== from) {
        path.push(seats[i]);
      }
    }
    return path;
  }

  // Short label for a flying bubble, at most 24 characters: "update → Manish".
  function describeMessage(m) {
    var target = m.to_name ? m.to_name : 'all';
    var label = m.type + ' → ' + target;
    if (label.length > 24) {
      label = label.slice(0, 23) + '…';
    }
    return label;
  }

  // Long messages travel as parts whose text starts with "[hh-part <group> i/n]\n"
// (see connector/src/chunk.ts). Show each group as ONE feed item: the part that
// carries the real type (part 1, or the last part for a 'done'), all bodies
// joined in order, newest seq. Input and output are newest-first.
var PART_RE = /^\[hh-part ([A-Za-z0-9]{10,40}) (\d{1,4})\/(\d{1,4})\]\n/;
function joinParts(messages) {
  var groups = {};
  var out = [];
  messages.forEach(function (m) {
    var hit = PART_RE.exec(m.text || '');
    if (!hit) { out.push(m); return; }
    var key = m.from_peer + ':' + hit[1];
    var g = groups[key];
    if (!g) {
      g = groups[key] = { total: +hit[3], parts: {}, msgs: [], item: null };
      g.item = {};
      out.push(g.item);
    }
    g.parts[+hit[2]] = (m.text || '').slice(hit[0].length);
    g.msgs.push(m);
  });
  Object.keys(groups).forEach(function (key) {
    var g = groups[key];
    var carrier = g.msgs.filter(function (m) { return m.type !== 'update'; })[0] || g.msgs[g.msgs.length - 1];
    var text = '';
    var missing = 0;
    for (var i = 1; i <= g.total; i++) {
      if (g.parts[i] === undefined) missing++; else text += g.parts[i];
    }
    if (missing) text += '\n\n[' + missing + ' of ' + g.total + ' parts not arrived yet]';
    var top = g.msgs.reduce(function (a, m) { return Math.max(a, m.seq); }, 0);
    var item = g.item;
    Object.keys(carrier).forEach(function (k) { item[k] = carrier[k]; });
    item.text = text;
    item.seq = top;
  });
  return out;
}

return { joinParts: joinParts, seatLayout: seatLayout, bubblePath: bubblePath, describeMessage: describeMessage };
});
