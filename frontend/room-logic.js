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

  return { seatLayout: seatLayout, bubblePath: bubblePath, describeMessage: describeMessage };
});
