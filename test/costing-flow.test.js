const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const TEST_TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "markmat-test-"));
const TEST_DB_PATH = path.join(TEST_TMP_DIR, "test-markmat.db");

process.env.MARKMAT_DB_PATH = TEST_DB_PATH;

const { createApp } = require("../src/index");
const { closeDb, calcMarkingArea } = require("../src/db");

function jsonRequest(server, options, body) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: addr.port,
        method: options.method || "GET",
        path: options.path,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          let parsed = null;
          if (data) {
            try {
              parsed = JSON.parse(data);
            } catch (e) {
              parsed = { raw: data };
            }
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

test("标线造价测算完整流程集成测试", async (t) => {
  let server;
  let app;

  const ctx = {};

  t.before(() => {
    app = createApp();
    server = app.listen(0);
  });

  t.after(() => {
    server.closeAllConnections?.();
    server.close();
    closeDb();
    for (const f of fs.readdirSync(TEST_TMP_DIR)) {
      try {
        fs.unlinkSync(path.join(TEST_TMP_DIR, f));
      } catch (_) {}
    }
    fs.rmdirSync(TEST_TMP_DIR);
  });

  await t.test("1. 登记一段道路，面积计算正确", async () => {
    const segInput = {
      name: "测试路（集成测试段）",
      length: 1000,
      lane_count: 4,
      zebra_crossing_count: 2,
      road_grade: "城市主干路",
    };

    const res = await jsonRequest(
      server,
      { method: "POST", path: "/api/segments" },
      segInput,
    );

    assert.equal(res.status, 201, "创建路段应返回 201");
    assert.ok(res.body.id, "应返回路段 id");
    assert.equal(res.body.name, segInput.name);
    assert.equal(res.body.length, segInput.length);
    assert.equal(res.body.lane_count, segInput.lane_count);

    const expectedArea = calcMarkingArea(segInput);
    assert.equal(
      res.body.marking_area,
      expectedArea,
      "标线面积应正确计算",
    );
    assert.equal(
      res.body.marking_area,
      round2(1000 * (4 - 1) * 0.15 + 1000 * 2 * 0.2 + 2 * 28),
      "手算面积校验：1000*3*0.15=450，1000*2*0.2=400，2*28=56，合计 906",
    );

    ctx.segmentId = res.body.id;
    ctx.segmentArea = expectedArea;
  });

  await t.test(
    "2. 列出三种材料在该路段的各自造价与可用年限",
    async () => {
      const segId = ctx.segmentId;
      const res = await jsonRequest(server, {
        method: "GET",
        path: `/api/segments/${segId}/cost-estimates`,
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.estimates.length, 3, "应返回三种材料的估算");
      assert.equal(res.body.segment.marking_area, ctx.segmentArea);

      const expected = [
        { name: "普通标线漆", price: 18, lifespan: 1.5 },
        { name: "热熔标线漆", price: 45, lifespan: 3 },
        { name: "双组份防滑材料", price: 120, lifespan: 5 },
      ];

      for (const exp of expected) {
        const est = res.body.estimates.find(
          (e) => e.material_name === exp.name,
        );
        assert.ok(est, `应包含材料 ${exp.name}`);
        assert.equal(est.unit_price, exp.price, `${exp.name} 单价应为 ${exp.price}`);
        assert.equal(
          est.estimated_lifespan,
          exp.lifespan,
          `${exp.name} 可用年限应为 ${exp.lifespan}`,
        );
        assert.equal(
          est.estimated_cost,
          round2(ctx.segmentArea * exp.price),
          `${exp.name} 在该路段的造价应为 面积*单价`,
        );
        assert.equal(
          est.marking_area,
          ctx.segmentArea,
          `${exp.name} 返回的标线面积应一致`,
        );
      }

      ctx.estimates = res.body.estimates;
    },
  );

  await t.test("3. 创建方案并挑一种材料加入方案", async () => {
    const planRes = await jsonRequest(
      server,
      { method: "POST", path: "/api/plans" },
      { name: "集成测试方案", budget: 100000 },
    );
    assert.equal(planRes.status, 201);
    assert.ok(planRes.body.id);
    assert.equal(planRes.body.total_cost, 0, "空方案总造价应为 0");
    assert.equal(planRes.body.budget_remaining, 100000);
    assert.equal(planRes.body.over_budget, false);

    const segId = ctx.segmentId;
    const hotMat = ctx.estimates.find(
      (e) => e.material_name === "热熔标线漆",
    );

    const addRes = await jsonRequest(
      server,
      { method: "POST", path: `/api/plans/${planRes.body.id}/items` },
      { segment_id: segId, material_id: hotMat.material_id },
    );

    assert.equal(addRes.status, 201, "加入方案应返回 201");
    assert.equal(addRes.body.items.length, 1, "方案应有 1 条明细");
    assert.equal(
      addRes.body.total_cost,
      hotMat.estimated_cost,
      "方案总造价应等于刚加入的明细造价",
    );
    assert.equal(
      addRes.body.budget_remaining,
      round2(100000 - hotMat.estimated_cost),
      "预算余量应联动更新",
    );
    assert.equal(
      addRes.body.over_budget,
      hotMat.estimated_cost > 100000,
      "超支判断应正确",
    );

    ctx.planId = planRes.body.id;
    ctx.hotMatCost = hotMat.estimated_cost;
  });

  await t.test(
    "4. 方案汇总总价并与预算比对给出超支或充足",
    async () => {
      const planId = ctx.planId;
      const budgetCheck = await jsonRequest(server, {
        method: "GET",
        path: `/api/plans/${planId}/budget-check`,
      });

      assert.equal(budgetCheck.status, 200);
      assert.equal(budgetCheck.body.budget, 100000);
      assert.equal(
        budgetCheck.body.total_cost,
        ctx.hotMatCost,
        "预算检查中总造价应与方案一致",
      );
      assert.equal(
        budgetCheck.body.budget_remaining,
        round2(100000 - ctx.hotMatCost),
        "预算余量计算正确",
      );
      assert.equal(
        budgetCheck.body.over_budget,
        false,
        "906*45=40770 < 100000，不应超支",
      );
      assert.match(
        budgetCheck.body.warning,
        /经费充足/,
        "经费充足时应提示经费充足",
      );
      assert.match(
        budgetCheck.body.warning,
        /剩余/,
        "经费充足时应提示剩余预算",
      );
    },
  );

  await t.test(
    "边界A：同段路重复加入方案应被挡（409冲突）",
    async () => {
      const planId = ctx.planId;
      const segId = ctx.segmentId;
      const hotMat = ctx.estimates.find(
        (e) => e.material_name === "热熔标线漆",
      );

      const dupRes = await jsonRequest(
        server,
        { method: "POST", path: `/api/plans/${planId}/items` },
        { segment_id: segId, material_id: hotMat.material_id },
      );

      assert.equal(dupRes.status, 409, "重复添加应返回 409 冲突");
      assert.ok(dupRes.body.error, "应返回错误信息");
      assert.match(
        dupRes.body.error,
        /已在方案中/,
        "错误信息应提示该路段已在方案中",
      );

      const planRes = await jsonRequest(server, {
        method: "GET",
        path: `/api/plans/${planId}`,
      });
      assert.equal(
        planRes.body.items.length,
        1,
        "重复添加失败，方案明细仍应为 1 条",
      );
      assert.equal(
        planRes.body.total_cost,
        ctx.hotMatCost,
        "总造价不应因重复添加而变化",
      );
    },
  );

  await t.test("边界B：删除明细后总价应联动减少", async () => {
    const planId = ctx.planId;

    const planBefore = await jsonRequest(server, {
      method: "GET",
      path: `/api/plans/${planId}`,
    });
    assert.equal(planBefore.body.items.length, 1);
    assert.equal(planBefore.body.total_cost, ctx.hotMatCost);

    const itemId = planBefore.body.items[0].id;
    const delRes = await jsonRequest(server, {
      method: "DELETE",
      path: `/api/plans/${planId}/items/${itemId}`,
    });
    assert.equal(delRes.status, 200, "删除明细应成功");
    assert.equal(delRes.body.items.length, 0, "删除后方案应为空");
    assert.equal(delRes.body.total_cost, 0, "删除后总造价应为 0");
    assert.equal(
      delRes.body.budget_remaining,
      100000,
      "预算余量应恢复为全额",
    );
    assert.equal(delRes.body.over_budget, false, "空方案不应超支");

    const budgetCheck = await jsonRequest(server, {
      method: "GET",
      path: `/api/plans/${planId}/budget-check`,
    });
    assert.equal(budgetCheck.body.total_cost, 0);
    assert.equal(budgetCheck.body.budget_remaining, 100000);
    assert.match(
      budgetCheck.body.warning,
      /经费充足/,
      "空方案预算检查仍应显示经费充足",
    );
  });

  await t.test(
    "边界C：预算正好等于造价时不超支（over_budget=false）",
    async () => {
      const segId = ctx.segmentId;
      const plainMat = ctx.estimates.find(
        (e) => e.material_name === "普通标线漆",
      );
      const exactBudget = plainMat.estimated_cost;

      const planRes = await jsonRequest(
        server,
        { method: "POST", path: "/api/plans" },
        { name: "边界测试-预算正好相等", budget: exactBudget },
      );
      assert.equal(planRes.status, 201);

      const addRes = await jsonRequest(
        server,
        { method: "POST", path: `/api/plans/${planRes.body.id}/items` },
        { segment_id: segId, material_id: plainMat.material_id },
      );
      assert.equal(addRes.status, 201);
      assert.equal(addRes.body.total_cost, exactBudget);
      assert.equal(
        addRes.body.budget_remaining,
        0,
        "预算正好相等时余额为 0",
      );
      assert.equal(
        addRes.body.over_budget,
        false,
        "预算正好等于造价时 over_budget 应为 false，不判定超支",
      );

      const budgetCheck = await jsonRequest(server, {
        method: "GET",
        path: `/api/plans/${planRes.body.id}/budget-check`,
      });
      assert.equal(budgetCheck.body.over_budget, false);
      assert.equal(budgetCheck.body.budget_remaining, 0);
      assert.match(
        budgetCheck.body.warning,
        /经费充足/,
        "预算正好等于造价也应判定为经费充足",
      );
    },
  );

  await t.test("5. 超支场景验证：预算小于造价时判定超支", async () => {
    const segId = ctx.segmentId;
    const expMat = ctx.estimates.find(
      (e) => e.material_name === "双组份防滑材料",
    );

    const planRes = await jsonRequest(
      server,
      { method: "POST", path: "/api/plans" },
      { name: "超支测试方案", budget: expMat.estimated_cost - 100 },
    );
    assert.equal(planRes.status, 201);

    const addRes = await jsonRequest(
      server,
      { method: "POST", path: `/api/plans/${planRes.body.id}/items` },
      { segment_id: segId, material_id: expMat.material_id },
    );
    assert.equal(addRes.status, 201);
    assert.equal(
      addRes.body.over_budget,
      true,
      "造价超过预算时 over_budget 应为 true",
    );
    assert.equal(
      addRes.body.budget_remaining,
      -100,
      "预算余量应为 -100",
    );

    const budgetCheck = await jsonRequest(server, {
      method: "GET",
      path: `/api/plans/${planRes.body.id}/budget-check`,
    });
    assert.equal(budgetCheck.body.over_budget, true);
    assert.match(
      budgetCheck.body.warning,
      /超支警告/,
      "超支时应提示超支警告",
    );
  });
});
