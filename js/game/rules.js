(function (global) {
  'use strict';

  // The laws of each game as pure functions: a game state and what happened
  // on the table go in, the next state and a list of balls to put back come
  // out.  Nothing here knows about the page or the physics.
  //
  // Sources: CBSA 《中式台球竞赛总则》(2017) for Chinese eight-ball, the WPA
  // rules for American eight- and nine-ball, the WPBSA rules for snooker.
  // Not modelled: called shots, "foul and a miss", stalemates, and laying a
  // snooker behind a free ball.
  const COLOURS = ['yellow', 'green', 'brown', 'blue', 'pink', 'black'];
  const BALL_NAMES = { red: '红球', color: '任意彩球', yellow: '黄球', green: '绿球', brown: '棕球', blue: '蓝球', pink: '粉球', black: '黑球' };
  const VALUES = { red: 1, yellow: 2, green: 3, brown: 4, blue: 5, pink: 6, black: 7 };
  const GROUPS = { solid: '全色球', stripe: '花色球' };
  const P = (player) => `P${player + 1}`;
  const isPool = (mode) => mode === 'chineseEight' || mode === 'eight' || mode === 'nine';
  const isEight = (mode) => mode === 'chineseEight' || mode === 'eight';

  // ballInHand: null, 'kitchen' (behind the head string), 'table' or 'd'.
  // mayStay: the cue ball in hand may also be played where it lies, until
  // somebody moves it (WPA, after a foul on the break).
  function createGame(mode) {
    return {
      mode, currentPlayer: 0, scores: [0, 0], winner: null,
      ballInHand: isPool(mode) ? 'kitchen' : mode === 'snooker' ? 'd' : null, mayStay: false,
      // A decision somebody owes before the next stroke; see choiceFor().
      pendingChoice: null,
      // Pool
      breakShot: isPool(mode), groups: [null, null], breakWarning: null,
      fouls: [0, 0], pushOut: null,
      // Snooker: the ball on, a free ball, and the re-spotted black
      snookerExpected: 'red', freeBall: false, decider: false,
    };
  }

  // A layout set up by hand is practice: nobody owes a break, the cue ball
  // stays where it was put, and any ball may be missing.
  function createPractice(mode, balls = []) {
    return { ...createGame(mode), breakShot: false, ballInHand: null, snookerExpected: balls.length ? nextBallOn(balls) : 'red' };
  }

  // judge() answers { game, spots, lift, message }: the next state, balls to
  // put back, whether a cue ball still on the table must be taken into hand.
  // What a stroke did, as the laws need it:
  //   first      the ball struck first, or null
  //   potted, offTable   object balls, in order
  //   cuePotted, cueOff
  //   railAfterContact   any ball reached a cushion after the first contact
  //   railBalls  ids of object balls that reached a cushion
  //   before, after      object balls on the table around the stroke
  //   illegalKitchen     from behind the line, straight onto a ball behind it
  //   snookered  the incoming player cannot see the ball on (snooker)
  //   lot        who won the toss for a re-spotted black
  function judge(previous, shot) {
    const verdict = judgeByGame(previous, shot), { ballInHand, mayStay } = verdict.game;
    return { ...verdict, lift: (ballInHand === 'd' || ballInHand === 'kitchen') && !mayStay };
  }

  function judgeByGame(previous, shot) {
    // Nothing but the cue ball on the table is practice of cushions and
    // position: there is nothing to rule on.
    if (!shot.before.length) return { game: { ...previous, ballInHand: null, mayStay: false }, spots: [], message: '' };
    const game = { ...previous, scores: [...previous.scores], groups: [...previous.groups], fouls: [...previous.fouls], ballInHand: null, mayStay: false, pendingChoice: null };
    if (isEight(game.mode)) return judgeEight(game, shot);
    if (game.mode === 'nine') return judgeNine(game, shot);
    if (game.mode === 'snooker') return judgeSnooker(game, shot);
    game.scores[0] += shot.potted.length;
    return { game, spots: [], message: shot.cueOff ? '母球飞出台面，已自动复位' : shot.cuePotted ? '母球落袋，已自动复位'
      : shot.potted.length ? `进球 ${shot.potted.length} 颗 · 可以继续练习` : '' };
  }

  function commonFouls(shot) {
    const reasons = [];
    if (shot.cuePotted) reasons.push('母球落袋');
    if (shot.cueOff) reasons.push('母球飞出台面');
    if (!shot.first) reasons.push('母球未碰到目标球');
    if (shot.offTable.length) reasons.push('目标球飞出台面');
    return reasons;
  }

  function judgeEight(game, shot) {
    const chinese = game.mode === 'chineseEight', me = game.currentPlayer, other = 1 - me;
    const breaking = game.breakShot, group = game.groups[me], { first, potted } = shot;
    game.breakShot = false;
    const onEight = Boolean(group) && !shot.before.some((ball) => ball.kind === group && ball.number !== 8);
    const eightDown = potted.some((ball) => ball.number === 8), eightOff = shot.offTable.some((ball) => ball.number === 8);
    const reasons = commonFouls(shot);
    if (first && !breaking) {
      if (shot.illegalKitchen) reasons.push('线后自由球直接击打了线后的球');
      if (onEight && first.number !== 8) reasons.push('应先碰 8 号球');
      else if (group && !onEight && (first.number === 8 || first.kind !== group)) reasons.push(first.number === 8 ? '提前先碰 8 号球' : '先碰了对方球组');
      else if (!group && first.number === 8) reasons.push('开放球局先碰 8 号球');
      // CBSA §9.2 and WPA: with nothing potted, some ball must reach a
      // cushion after the first contact.
      if (!potted.length && !shot.railAfterContact) reasons.push('击球后没有球碰库');
    }
    const foul = reasons.length > 0, spots = [];

    if (breaking) {
      // §5.4: an 8 potted (or jumped) on the break is spotted, never a loss.
      if (eightDown || eightOff) spots.push({ id: '8', spot: 'foot' });
      const spotted = spots.length ? '，8 号球已放回置球点' : '';
      if (foul) {
        // §5.3/§5.5: ball in hand behind the head string.  WPA also lets a cue
        // ball that is still on the table be played where it lies.
        game.currentPlayer = other; game.ballInHand = 'kitchen';
        game.mayStay = !chinese && !shot.cuePotted && !shot.cueOff;
        return { game, spots, message: `开球犯规（${reasons.join('、')}），${P(other)} ${game.mayStay ? '可按现有球位打，或把母球拿到开球线后' : '开球线后自由球'}${spotted}` };
      }
      if (!potted.length && shot.railBalls.length < 4) {
        if (chinese && game.breakWarning === me) {
          game.winner = other;
          return { game, spots, message: `${P(me)} 再次开球不合法，判负本局` };
        }
        game.pendingChoice = { kind: 'illegalBreak', chooser: other, breaker: me };
        return { game, spots, message: `非法开球：只有 ${shot.railBalls.length} 颗目标球碰库，请 ${P(other)} 选择处理方式` };
      }
      game.breakWarning = null;
      if (potted.length) return { game, spots, message: `开球进球，${P(me)} 继续击球 · 球局仍开放${spotted}` };
      game.currentPlayer = other;
      return { game, spots, message: `合法开球，${shot.railBalls.length} 颗目标球碰库 · 轮到 ${P(other)}` };
    }

    if (eightDown || eightOff) {
      const won = eightDown && !foul && onEight;
      game.winner = won ? me : other;
      return { game, spots, message: won ? `漂亮！${P(me)} 合法打进 8 号球`
        : eightOff ? `8 号球飞出台面，${P(other)} 获胜` : `8 号球提前或犯规落袋，${P(other)} 获胜` };
    }
    let message = '';
    if (!game.groups[0] && !foul) {
      // CBSA §7.2/§7.5: the table stays open until a player pots a ball of
      // the group struck first.  WPA lets any legally potted ball decide.
      const decided = chinese ? (potted.some((ball) => ball.kind === first.kind) ? first.kind : null) : potted[0]?.kind;
      if (decided) {
        game.groups[me] = decided; game.groups[other] = decided === 'solid' ? 'stripe' : 'solid';
        message = `${P(me)} 分组：${GROUPS[decided]}`;
      }
    }
    const own = game.groups[me], legal = own ? potted.filter((ball) => ball.kind === own).length : chinese ? 0 : potted.length;
    game.scores[me] += legal;
    if (foul) {
      // §22: ball in hand anywhere; a cue ball still on the cloth stays put
      // until the incoming player picks it up.
      game.currentPlayer = other; game.ballInHand = 'table';
      message = `${P(me)} 犯规（${reasons.join('、')}），${P(other)} 获得自由球`;
    } else if (!legal) {
      game.currentPlayer = other;
      if (!own && potted.length && chinese) message = '先碰的球组没有进球，球局仍开放，交换球权';
    }
    return { game, spots, message };
  }

  const lowestNumber = (balls) => (balls.length ? Math.min(...balls.map((ball) => ball.number)) : null);

  function judgeNine(game, shot) {
    const me = game.currentPlayer, other = 1 - me, breaking = game.breakShot, pushed = game.pushOut === 'declared';
    const { first, potted } = shot, lowest = lowestNumber(shot.before);
    game.breakShot = false; game.pushOut = null;
    const reasons = commonFouls(shot);
    if (pushed) {
      // On a push out neither the first ball nor a rail matters.
      const miss = reasons.indexOf('母球未碰到目标球');
      if (miss >= 0) reasons.splice(miss, 1);
    } else if (first && first.number !== lowest) reasons.push(`应先碰 ${lowest} 号球`);
    else if (first && !potted.length) {
      if (breaking && shot.railBalls.length < 4) reasons.push(`开球只有 ${shot.railBalls.length} 颗目标球碰库`);
      else if (!breaking && !shot.railAfterContact) reasons.push('击球后没有球碰库');
    }
    const foul = reasons.length > 0, nineDown = potted.some((ball) => ball.number === 9);
    if (nineDown && !foul && !pushed) {
      game.scores[me] += 1; game.winner = me;
      return { game, spots: [], message: `${P(me)} 合法打进 9 号球，赢得本局` };
    }
    const nineOff = shot.offTable.some((ball) => ball.number === 9), spots = nineDown || nineOff ? [{ id: '9', spot: 'foot' }] : [];
    const back = spots.length ? '，9 号球已放回置球点' : '';
    if (foul) {
      game.fouls[me] += 1; game.currentPlayer = other; game.ballInHand = 'table';
      if (game.fouls[me] >= 3) {
        game.winner = other;
        return { game, spots, message: `${P(me)} 连续三次犯规，${P(other)} 赢得本局` };
      }
      return { game, spots, message: `犯规：${reasons.join('、')}，${P(other)} 获得自由球${back}${game.fouls[me] === 2 ? ` · ${P(me)} 已连续两次犯规，再犯判负` : ''}` };
    }
    game.fouls[me] = 0;
    if (pushed) {
      game.pendingChoice = { kind: 'pushOut', chooser: other, shooter: me };
      return { game, spots, message: `${P(me)} 推球完成${back}，请 ${P(other)} 选择由谁接着打` };
    }
    game.scores[me] += potted.length;
    if (!potted.length) game.currentPlayer = other;
    if (breaking) {
      game.pushOut = 'available';
      return { game, spots, message: `${potted.length ? `开球进球，${P(me)} 继续` : `合法开球，轮到 ${P(other)}`} · 这一杆可以推球` };
    }
    return { game, spots, message: '' };
  }

  // The ball on for a player coming to the table.
  function nextBallOn(balls) {
    if (balls.some((ball) => ball.value === 1)) return 'red';
    return COLOURS.find((id) => balls.some((ball) => ball.id === id)) || 'black';
  }

  function judgeSnooker(game, shot) {
    const me = game.currentPlayer, other = 1 - me, on = game.snookerExpected;
    const { first, potted } = shot;
    const isOn = (ball) => (on === 'red' ? ball.value === 1 : on === 'color' ? ball.value > 1 : ball.id === on);
    // With a free ball any ball may stand in for the ball on, at its value.
    const stand = game.freeBall && first && !isOn(first) ? first : null;
    game.freeBall = false;
    const legalFirst = first && (isOn(first) || stand);
    const counts = (ball) => (stand && ball.id === stand.id) || (on === 'color' ? ball.id === first?.id : isOn(ball));
    // Which makes it worth the ball on in a foul as well.
    const worth = (ball) => (stand && ball.id === stand.id ? VALUES[on] : ball.value);
    let foul = shot.cuePotted || shot.cueOff || shot.offTable.length > 0 || !legalFirst || potted.some((ball) => !counts(ball));
    const colours = [...potted, ...shot.offTable].filter((ball) => ball.value > 1);
    const clearing = !shot.before.some((ball) => ball.value === 1) && on !== 'color';
    const onPotted = potted.some((ball) => isOn(ball) && ball.id !== stand?.id);
    // A colour stays down only when potted in its turn during the clearance.
    const stays = (ball) => !foul && clearing && ball.id === on;
    const spots = () => colours.filter((ball) => !stays(ball)).sort((a, b) => b.value - a.value).map((ball) => ({ id: ball.id, spot: 'own' }));

    if (foul) {
      const penalty = Math.max(4, on === 'color' ? 0 : VALUES[on], first ? worth(first) : 0, ...potted.map(worth), ...shot.offTable.map(worth));
      game.scores[other] += penalty;
      const back = spots(), table = shot.after.concat(colours);
      const message = `犯规，${P(other)} 获得 ${penalty} 分`;
      // With only the black left, the first score or foul ends the frame.
      if (on === 'black') return finishFrame(game, shot, back, message);
      game.snookerExpected = nextBallOn(table);
      if (shot.cuePotted || shot.cueOff) game.ballInHand = 'd';
      game.currentPlayer = other;
      game.freeBall = Boolean(shot.snookered);
      game.pendingChoice = { kind: 'snookerFoul', chooser: other, offender: me };
      return { game, spots: back, message: message + (game.freeBall ? ' · 被斯诺克，可打自由球' : '') };
    }

    const points = on === 'red' ? potted.length : on === 'color' ? potted.length && first.value : potted.length ? VALUES[on] : 0;
    game.scores[me] += points;
    if (!points) {
      game.currentPlayer = other;
      game.snookerExpected = on === 'color' || on === 'red' ? nextBallOn(shot.after) : on;
      return { game, spots: [], message: '' };
    }
    const left = shot.after.concat(colours.filter((ball) => !stays(ball)));
    if (on === 'black' && onPotted) return finishFrame(game, shot, [], `${P(me)} 打进黑球`);
    if (!left.length) return finishFrame(game, shot, [], `${P(me)} 清台`);
    if (on === 'red' && left.some((ball) => ball.value > 1)) game.snookerExpected = 'color';
    else if (on === 'red' || on === 'color' || onPotted) game.snookerExpected = nextBallOn(left);
    return { game, spots: spots(), message: `${P(me)} 得 ${points} 分 · 下一目标：${BALL_NAMES[game.snookerExpected]}` };
  }

  // Scores level after the black: it goes back on its spot, lots are drawn
  // for who plays first, from the D, and the next score or foul decides.
  function finishFrame(game, shot, spots, message) {
    const [a, b] = game.scores;
    if (a !== b) {
      game.winner = a > b ? 0 : 1;
      return { game, spots, message: `${message}，${P(game.winner)} 以 ${Math.max(a, b)} : ${Math.min(a, b)} 赢得本局` };
    }
    game.decider = true; game.snookerExpected = 'black'; game.ballInHand = 'd';
    game.currentPlayer = shot.lot ?? 1 - game.currentPlayer;
    return { game, spots: [{ id: 'black', spot: 'own' }], message: `${a} 平，黑球重置决胜，抽签由 ${P(game.currentPlayer)} 先打` };
  }

  // The panel for a pending decision: what to ask and what can be answered.
  function choiceFor(game) {
    const pending = game.pendingChoice;
    if (!pending) return null;
    const chooser = P(pending.chooser);
    if (pending.kind === 'illegalBreak') {
      const breaker = P(pending.breaker);
      return { title: '非法开球', text: `${breaker} 开球后没有进球，碰库的目标球不足 4 颗。请 ${chooser} 选择：`, waiting: `非法开球 · 等待 ${chooser} 选择`,
        options: [['rebreak-self', `${chooser} 重新开球`], ['rebreak-breaker', `${breaker} 再开一次`], ['accept', `${chooser} ${game.mode === 'chineseEight' ? '自由球接着打' : '按现有球位接着打'}`]] };
    }
    if (pending.kind === 'pushOut') {
      return { title: '推球', text: `${P(pending.shooter)} 推球完成。请 ${chooser} 选择：`, waiting: `推球 · 等待 ${chooser} 选择`,
        options: [['take', `${chooser} 接着打`], ['return', `让 ${P(pending.shooter)} 打`]] };
    }
    return { title: '犯规', text: `${P(pending.offender)} 犯规。请 ${chooser} 选择：`, waiting: `犯规 · 等待 ${chooser} 选择`,
      options: [['take', `${chooser} ${game.freeBall ? '打自由球' : '接着打'}`], ['return', `要求 ${P(pending.offender)} 再打`]] };
  }

  // Answer it.  `rerack` asks for a fresh rack; the state already fits it.
  function choose(previous, option) {
    const pending = previous.pendingChoice;
    if (!pending || !choiceFor(previous).options.some(([id]) => id === option)) return null;
    const game = { ...previous, pendingChoice: null };
    if (pending.kind === 'illegalBreak') {
      const chinese = previous.mode === 'chineseEight';
      if (option === 'accept') {
        // CBSA §5.2 gives ball in hand with the table; WPA takes it as it lies.
        game.currentPlayer = pending.chooser; game.ballInHand = chinese ? 'table' : null;
        return { game, rerack: false, message: `${P(pending.chooser)} 接受台面${chinese ? '，获得自由球' : ''}` };
      }
      const again = option === 'rebreak-breaker', breaker = again ? pending.breaker : pending.chooser;
      const fresh = { ...createGame(previous.mode), scores: [...previous.scores], currentPlayer: breaker, breakWarning: again ? breaker : null };
      return { game: fresh, rerack: true, message: again ? `重新摆球，${P(breaker)} 再次开球${chinese ? '（再犯判负）' : ''}` : `重新摆球，由 ${P(breaker)} 开球` };
    }
    const giver = pending.kind === 'pushOut' ? pending.shooter : pending.offender;
    game.currentPlayer = option === 'take' ? pending.chooser : giver;
    if (option === 'return') game.freeBall = false;
    return { game, rerack: false, message: `轮到 ${P(game.currentPlayer)}` };
  }

  // Announce or withdraw a push out before the stroke.
  function togglePushOut(previous) {
    if (!previous.pushOut) return previous;
    return { ...previous, pushOut: previous.pushOut === 'declared' ? 'available' : 'declared' };
  }

  // One line of what the player at the table has to do.
  function hint(game, balls) {
    if (game.winner != null) return `本局已结束 · ${P(game.winner)} 获胜`;
    if (!balls.length) return '台面上只有母球：自由练习，不作判罚';
    if (isEight(game.mode)) {
      if (game.groups[0]) return `P1 ${GROUPS[game.groups[0]]} · P2 ${GROUPS[game.groups[1]]}`;
      if (game.breakShot) return '开球：至少进 1 球或 4 颗目标球碰库';
      return game.mode === 'chineseEight' ? '开放球局：打进先碰球组的球即确定球组' : '开放球局：合法打进的全色或花色球确定球组';
    }
    if (game.mode === 'nine') {
      if (game.pushOut === 'declared') return '已宣布推球：不要求先碰最小号，也不要求碰库';
      return `应先碰 ${lowestNumber(balls) ?? '—'} 号球${game.breakShot ? ' · 至少进 1 球或 4 颗碰库' : ''}`;
    }
    if (game.mode === 'snooker') return `${game.decider ? '决胜黑球' : `当前目标：${BALL_NAMES[game.snookerExpected]}`}${game.freeBall ? ' · 自由球，可打任意球代替' : ''}`;
    return '瞄准线显示考虑当前杆法后的模拟轨迹';
  }

  global.BilliardsRules = { createGame, createPractice, judge, choiceFor, choose, togglePushOut, hint, nextBallOn, BALL_NAMES };
})(window);
