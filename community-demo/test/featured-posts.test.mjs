// #306 板块精选帖：权限、每板块上限、取消精选与列表排序。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalDatabase as database } from "../dev/local-db.mjs";
import { api } from "../server/api.js";
import { orderPosts } from "../ui/feedSort.js";

const root = "/api/community";

function client(env, name) {
  return async (path = root, body) => {
    const headers = new Headers({Origin: "https://community.test"});
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const preview = name ? {id: name, email: name + "@example.test", preview: true} : undefined;
    const response = await api(new Request("https://community.test" + path, {
      method: body === undefined ? "GET" : "POST", headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    }), env, preview);
    return {status: response.status, data: await response.json()};
  };
}

async function setup() {
  const env = {DB: database(), COMMUNITY_REVIEWERS: "operator@example.test"};
  const reviewer = client(env, "operator");
  const writer = client(env, "writer");
  const other = client(env, "other");
  for (const [who] of [[writer], [other]]) {
    const {user} = (await who()).data;
    const issued = await reviewer(root + "/invite", {account: user.id});
    assert.equal((await who(root + "/verify", {code: issued.data.code})).status, 200);
  }
  return {env, reviewer, writer, other};
}

async function publish(env, who, title, {type = "discussion", circle} = {}) {
  const result = await who(root + "/posts", {type, title, body: title + " 的正文内容，供精选测试使用。",
    token: "ft-" + Math.random().toString(36).slice(2), circle});
  assert.equal(result.status, 201, JSON.stringify(result.data));
  // 精选只针对已公开的帖子；这里跳过风险复核，专测精选逻辑。
  await env.DB.prepare("UPDATE posts SET decision='allow' WHERE id=?").bind(result.data.id).run();
  return result.data.id;
}

test("#306 审核员可设精选，普通成员不行，取消后恢复原状", async () => {
  const {env, reviewer, writer, other} = await setup();
  const id = await publish(env, writer, "值得推荐的一条讨论");

  const denied = await other(root + "/posts/" + id + "/feature", {featured: true});
  assert.equal(denied.status, 403);

  const featured = await reviewer(root + "/posts/" + id + "/feature", {featured: true});
  assert.equal(featured.status, 200, JSON.stringify(featured.data));
  assert.equal(featured.data.featured, true);

  let snapshot = (await writer()).data;
  const post = snapshot.posts.find(item => item.id === id);
  assert.equal(post.featured, true);
  assert.equal(snapshot.canFeature, false);

  const reviewerSnapshot = (await reviewer()).data;
  assert.equal(reviewerSnapshot.canFeature, true);

  const unfeatured = await reviewer(root + "/posts/" + id + "/feature", {featured: false});
  assert.equal(unfeatured.data.featured, false);
  snapshot = (await writer()).data;
  assert.equal(snapshot.posts.find(item => item.id === id).featured, false);
});

test("#306 每个板块最多 3 篇精选，第 4 篇被拒", async () => {
  const {env, reviewer, writer} = await setup();
  const ids = [];
  for (let i = 1; i <= 4; i++) ids.push(await publish(env, writer, "推荐 " + i));
  for (const id of ids.slice(0, 3)) {
    assert.equal((await reviewer(root + "/posts/" + id + "/feature", {featured: true})).status, 200);
  }
  const fourth = await reviewer(root + "/posts/" + ids[3] + "/feature", {featured: true});
  assert.equal(fourth.status, 409);
  assert.match(fourth.data.error, /3 篇/);

  // 取消一篇后可以再设。
  assert.equal((await reviewer(root + "/posts/" + ids[0] + "/feature", {featured: false})).status, 200);
  assert.equal((await reviewer(root + "/posts/" + ids[3] + "/feature", {featured: true})).status, 200);
});

test("#306 圈子精选按圈子单独计数，圈主可以在本圈设置", async () => {
  const {env, reviewer, writer} = await setup();
  const created = await writer(root + "/circles", {name: "精选测试圈", description: "圈内交流。", visibility: "public"});
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const circle = created.data.id;

  // 板块的 3 个名额先占满。
  for (let i = 1; i <= 3; i++) {
    const id = await publish(env, writer, "板块帖 " + i);
    assert.equal((await reviewer(root + "/posts/" + id + "/feature", {featured: true})).status, 200);
  }

  // 圈子帖单独计数：圈主（writer）可以在本圈设置精选，不受板块名额影响。
  const circlePost = await publish(env, writer, "圈内精选", {circle});
  const scoped = await writer(root + "/posts/" + circlePost + "/feature", {featured: true});
  assert.equal(scoped.status, 200, JSON.stringify(scoped.data));

  // 同一圈子第 4 篇才会被上限拦住。
  const ids = [circlePost];
  for (let i = 1; i <= 3; i++) ids.push(await publish(env, writer, "圈内帖 " + i, {circle}));
  for (const id of ids.slice(1, 3)) {
    assert.equal((await writer(root + "/posts/" + id + "/feature", {featured: true})).status, 200);
  }
  assert.equal((await reviewer(root + "/posts/" + ids[3] + "/feature", {featured: true})).status, 409);
});
test("#306 公共板块不借用圈子精选名额", async () => {
  const {env,reviewer,writer}=await setup();
  const created=await writer(root+"/circles",{name:"读书会",description:"每月共读。",visibility:"public"});
  assert.equal(created.status,201);
  for(let i=0;i<3;i++) {
    const id=await publish(env,writer,"每月共读 "+i,{circle:created.data.id});
    assert.equal((await writer(root+"/posts/"+id+"/feature",{featured:true})).status,200);
  }
  const id=await publish(env,writer,"公共推荐");
  assert.equal((await reviewer(root+"/posts/"+id+"/feature",{featured:true})).status,200);
});

test("#306 四种排序的逐页结果都为置顶、精选、普通，兼容已经打开的旧分页", async () => {
  const {env,reviewer,writer}=await setup();
  const ids=[];
  for(const [i,title] of ["旧置顶","早期推荐","普通近况"].entries()) {
    const id=await publish(env,writer,title);
    const published="2030-01-0"+(i+1)+"T00:00:00.000Z";
    await env.DB.prepare("UPDATE posts SET pinned=?,published=?,date=? WHERE id=?")
      .bind(i===0?1:0,published,published,id).run();
    ids.push(id);
  }
  assert.equal((await reviewer(root+"/posts/"+ids[1]+"/feature",{featured:true})).status,200);
  for(const sort of ["active","newest","replies","hot"]) {
    // Unique title query prefix is not needed: the optional school/resource filters are independent.
    const path=root+"/posts?view=discussion&circle=community&sort="+sort+"&limit=1";
    const page=async cursor=>(await writer(path+(cursor?"&cursor="+encodeURIComponent(cursor):""))).data;
    const first=await page(null); assert.equal(first.posts[0].id,ids[0],sort);
    const second=await page(first.cursor); assert.equal(second.posts[0].id,ids[1],sort);
    const third=await page(second.cursor); assert.equal(third.posts[0].id,ids[2],sort);
    const old=JSON.parse(first.cursor);old[0]=1;
    assert.equal((await page(JSON.stringify(old))).posts[0].id,ids[2],sort);
    const found=(await writer(path+"&q="+encodeURIComponent("早期推荐"))).data;
    assert.equal(found.posts[0].id,ids[1]);
  }
});

test("#306 同板块四篇公开帖并行设置精选，只有三篇成功且仅三次设置流水", async () => {
  const {env,reviewer,writer}=await setup();
  const ids=[];
  for(let i=0;i<4;i++) ids.push(await publish(env,writer,"并行推荐 "+i));
  const responses=await Promise.all(ids.map(id=>reviewer(root+"/posts/"+id+"/feature",{featured:true})));
  const selected=(await env.DB.prepare("SELECT id FROM posts WHERE type='discussion' AND circle IS NULL AND featured=1").all()).results;
  const audit=(await env.DB.prepare("SELECT target FROM moderation_events WHERE action='featured'").all()).results;
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,200,200,409]);
  assert.equal(selected.length,3);assert.equal(audit.length,3);
  assert.deepEqual(audit.map(r=>r.target).sort(),selected.map(r=>r.id).sort());
});

test("#306 下架、撤回自动退出精选；恢复不带回旧精选", async () => {
  const {env,reviewer,writer}=await setup();
  const ids=[];
  for(let i=0;i<4;i++) ids.push(await publish(env,writer,"生命周期推荐 "+i));
  const select=id=>reviewer(root+"/posts/"+id+"/feature",{featured:true});
  const read=id=>env.DB.prepare("SELECT featured,featured_at,decision FROM posts WHERE id=?").bind(id).first();
  for(const id of ids.slice(0,3)) assert.equal((await select(id)).status,200);
  assert.equal((await reviewer(root+"/posts/"+ids[0]+"/hide",{reason:"本轮不再展示。"})).status,200);
  assert.equal((await select(ids[3])).status,200);
  assert.equal((await reviewer(root+"/posts/"+ids[0]+"/restore",{reason:"普通展示。"})).status,200);
  assert.equal((await read(ids[0])).featured_at,null);
  assert.equal(Number((await read(ids[0])).featured),0);
  assert.equal((await writer(root+"/posts/"+ids[1]+"/withdraw",{})).status,200);
  const withdrawn=await read(ids[1]);
  assert.equal(withdrawn.decision,"withdrawn");assert.equal(withdrawn.featured,0);assert.equal(withdrawn.featured_at,null);
  assert.equal((await select(ids[0])).status,200);
  assert.equal((await reviewer(root+"/posts/"+ids[0]+"/feature",{featured:false})).status,200);
  const audit=(await env.DB.prepare("SELECT action FROM moderation_events WHERE target=? ORDER BY rowid").bind(ids[0]).all()).results;
  assert.deepEqual(audit.map(r=>r.action),["featured","hidden","restore","featured","unfeatured"]);
});

test("#306 官方发布和经验与资源板块各自共享三个精选名额", async () => {
  const {env,reviewer,writer}=await setup();
  env.COMMUNITY_MENTORS="mentor@example.test";env.COMMUNITY_DEVELOPERS="developer@example.test";
  const mentor=client(env,"mentor"),developer=client(env,"developer");
  for(const who of [mentor,developer]) {
    const {user}=(await who()).data;
    const issued=await reviewer(root+"/invite",{account:user.id});
    assert.equal((await who(root+"/verify",{code:issued.data.code})).status,200);
  }
  const select=id=>reviewer(root+"/posts/"+id+"/feature",{featured:true});
  const ids=[];
  for(const [type,who,title] of [
    ["letter",mentor,"老师推荐甲"],["release",developer,"开发进展甲"],["letter",mentor,"老师推荐乙"],["release",developer,"开发进展乙"],
    ["experience",writer,"经验交流甲"],["resource",writer,"学习资料甲"],["resource",writer,"学习资料乙"],["experience",writer,"经验交流乙"]
  ]) ids.push(await publish(env,who,title,{type}));
  for(const [i,id] of ids.entries()) {
    const status=(await select(id)).status;
    assert.equal(status,i===3||i===7 ? 409 : 200);
  }
});

test("#306 普通编辑保留精选，进入复核自动退出，复核通过不恢复精选", async () => {
  const {env,reviewer,writer}=await setup();
  const title="关于选课的交流";
  const id=await publish(env,writer,title);
  const path=root+"/posts/"+id;
  assert.equal((await reviewer(path+"/feature",{featured:true})).status,200);
  const read=()=>env.DB.prepare("SELECT title,body,featured,featured_at,decision FROM posts WHERE id=?").bind(id).first();
  const current=await read();
  const normal=await writer(path+"/edit",{title:"选课交流补充",body:"想了解课程安排。",original:{title:current.title,body:current.body}});
  assert.equal(normal.status,200);assert.equal(normal.data.decision,"allow");
  const next=await read();assert.equal(next.featured,1);assert.equal(next.featured_at,current.featured_at);
  const reviewed=await writer(path+"/edit",{title:next.title,body:"网传下周考试取消，请大家留意。",original:{title:next.title,body:next.body}});
  assert.equal(reviewed.status,200);assert.equal(reviewed.data.decision,"review");
  const hidden=await read();assert.equal(hidden.featured,0);assert.equal(hidden.featured_at,null);
  assert.equal((await reviewer(root+"/review/"+id,{verdict:"allow"})).status,200);
  const restored=await read();assert.equal(restored.decision,"allow");assert.equal(restored.featured,0);assert.equal(restored.featured_at,null);
});
