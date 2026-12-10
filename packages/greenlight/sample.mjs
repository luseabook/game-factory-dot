// Deliberately synthetic. The source cards do not claim market research,
// user feedback, externally checked names, or any commercial/IP clearance.
const examples = [
  {
    title: "借风翻页",
    pitch: "一手翻开地图，另一面显示正在逼近的沙线；你要在眼前路线和背面情报之间做取舍。",
    mechanic: "划过页脊会互换信息面与行走面；翻页成本是移动机会。",
    assumption: "遮蔽信息会改变决策，而不只是增加读图负担。",
    experiment: "同样的沙线分别从近路、远路逼近，对比立即前进与先翻页。",
    scores: [25, 15, 24, 24],
  },
  {
    title: "折光航道",
    pitch: "从直击与借墙反弹中选择，把能量盘及时送到接收器。",
    mechanic: "直击路短但会被中间隔板挡住；借上沿反弹可绕过屏障，但到达更晚。",
    assumption: "通道开阔而时间紧时直击更好；中央被挡而时间足时借墙更好。",
    experiment: "两种局势分别以相同起点与时间窗口跑直击、借墙及按局势选择，核对接收器结果与剩余时间。",
    scores: [24, 17, 23, 23],
  },
  {
    title: "瓶口接力",
    pitch: "把颜色有限的气体倒入能量瓶，宁可牺牲稳定性也要保住组队加成。",
    mechanic: "合瓶压缩占位但增加压力；分瓶安全但吃库存格。",
    assumption: "压力约束能让合并和拆分在不同阶段各有价值。",
    experiment: "分别用瓶位紧张和压力紧张的状态比较合并、拆分。",
    scores: [20, 20, 20, 22],
  },
  {
    title: "盒格回声",
    pitch: "每一次移动都会给下一回合留下同方向回声，出口就在会重复移动的桥后。",
    mechanic: "上一回合写下的是未来的移动指令；停步可消去回声但会浪费一格时间。",
    assumption: "玩家能先用回声搭桥，再用停步避免越过出口。",
    experiment: "给必跨缺口和必须停在出口的两个场景，比较连续移动、插入停步。",
    scores: [22, 21, 19, 20],
  },
  {
    title: "雨篷拐角",
    pitch: "将雨水从屋角引入水箱，还要让楼下的门洞保持干燥。",
    mechanic: "一个活动挡板只控制局部斜率；满载时溢水会改变后续水路。",
    assumption: "故意留空某个水箱可在暴雨局势救场。",
    experiment: "比较先蓄满与先留余量，在阵雨和持续暴雨里记录进水与溢流。",
    scores: [23, 19, 22, 23],
    checks: {ip: "pending"},
  },
  {
    title: "影面拾光",
    pitch: "用一束灯找出倒影里的路，但照得越亮，追光的影子越容易跟上。",
    mechanic: "亮度提高会揭示更多路径同时累计追踪暴露；停灯中断两者。",
    assumption: "玩家能在未知路径和已知危险两种局势下选择不同亮度。",
    experiment: "固定探索预算，对比高低亮度在隐路、追踪局势的净前进。",
    scores: [22, 20, 22, 20],
  },
  {
    title: "晨班换轨",
    pitch: "让两趟小车共用一组道岔，面对抢先通过和后车被卡之间的取舍。",
    mechanic: "道岔切换后短时锁定，先放行的车辆会占住一侧缓冲区。",
    assumption: "切换锁定能让清一辆与批量清车之间存在节奏决策。",
    experiment: "稀疏和成团到车各一次，对比早切、晚切及按队列决定。",
    scores: [20, 22, 20, 21],
  },
  {
    title: "纸塘张力",
    pitch: "用钩线牵住漂浮纸片；收线能快拉近，但牵住两片时容易撕裂。",
    mechanic: "张力由收线速度与同时牵引片数共同决定，松线会失去位置。",
    assumption: "短拉比恒定拉更适合多片，单片时反而不经济。",
    experiment: "给单片直道与多片弯道，分别对比持续收线、短拉缓放。",
    scores: [20, 21, 19, 22],
  },
  {
    title: "星屑换拍",
    pitch: "让小星群听同一个节拍，密集和稀疏区域需要不同的拍数。",
    mechanic: "单一拍长可在安全空拍修改；密集节拍清路快但消耗蓄力。",
    assumption: "能量的机会成本能避免恒快成为通解。",
    experiment: "用稀疏阻挡和密集阻挡验证恒快、恒慢及按密度调整。",
    scores: [19, 20, 24, 20],
  },
  {
    title: "浮岛压舱",
    pitch: "把货箱推到两侧浮台保持平衡，但想捡奖励就要短暂允许倾斜。",
    mechanic: "左右重量决定倾斜，倾斜会使货箱自行滑移并牺牲控制权。",
    assumption: "短暂失衡有收益，但只在有足够回正空间时值得。",
    experiment: "先设开阔和边缘两种位置，比较保持平衡、主动倾斜。",
    scores: [20, 20, 21, 21],
  },
];

export function demoCandidates() {
  return examples.map((entry, index) => {
    const id = `candidate-${String.fromCharCode(97 + index)}`;
    const [hook, micro, retention, feasibility] = entry.scores;
    return {
      id,
      title: entry.title,
      pitch: entry.pitch,
      mechanic: entry.mechanic,
      source: {
        kind: "original_hypothesis",
        reference: `内部示例 ${id}（合成夹具，不是市场发现）`,
        observedAt: "2026-12-10",
        observation: "无外部观察；仅用于验证批次筛选流程。",
        assumption: entry.assumption,
        experiment: entry.experiment,
      },
      checks: {ip: "clear", name: "clear", template: "clear", ...entry.checks},
      scores: {hook, micro, retention, feasibility},
    };
  });
}
