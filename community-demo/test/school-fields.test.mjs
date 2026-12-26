// #195 学校与院系：资料字段、帖子带出作者学校、按学校筛选与搜索。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalDatabase as database } from "../dev/local-db.mjs";
import { api } from "../server/api.js";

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

async function setup(names = ["alice", "bob"]) {
  const env = {DB: database(), COMMUNITY_REVIEWERS: "operator@example.test"};
  const reviewer = client(env, "operator");
  const people = {};
  for (const name of names) {
    const who = client(env, name);
    const {user} = (await who()).data;
    const issued = await reviewer(root + "/invite", {account: user.id});
    assert.equal((await who(root + "/verify", {code: issued.data.code})).status, 200);
    people[name] = who;
  }
  return {env, reviewer, ...people};
}

async function saveProfile(who, fields) {
  const current = (await who()).data.user.profile;
  return who(root + "/profile", {name: current.name, handle: current.handle, bio: current.bio ?? "", ...fields});
}

async function publish(who, title, body = "正文内容示例。") {
  const result = await who(root + "/posts", {type: "discussion", title, body, token: "sc-" + Math.random().toString(36).slice(2)});
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.id;
}

test("#195 资料可保存学校与院系，帖子带出作者学校", async () => {
  const {alice} = await setup();
  const saved = await saveProfile(alice, {school: "依门大学", department: "计算机学院"});
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.school, "依门大学");
  assert.equal(saved.data.department, "计算机学院");

  const id = await publish(alice, "学校字段测试帖");
  const snapshot = (await alice()).data;
  assert.equal(snapshot.user.profile.school, "依门大学");
  const post = snapshot.posts.find(item => item.id === id);
  assert.equal(post.authorSchool, "依门大学");
});

test("#195 学校与院系的格式校验", async () => {
  const {alice} = await setup();
  assert.equal((await saveProfile(alice, {school: "校".repeat(61)})).status, 400);
  assert.equal((await saveProfile(alice, {school: "依门\u0007大学"})).status, 400);
  assert.equal((await saveProfile(alice, {department: "院".repeat(61)})).status, 400);
  // 院系可以留空。
  const cleared = await saveProfile(alice, {school: "依门大学", department: ""});
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.department, "");
});

test("#195 帖子列表可按学校筛选，搜索也能命中学校", async () => {
  const {alice, bob} = await setup();
  await saveProfile(alice, {school: "依门大学"});
  await saveProfile(bob, {school: "另一所大学"});
  const alicePost = await publish(alice, "新生答疑与学习安排");
  const bobPost = await publish(bob, "宿舍介绍与开放日");

  const filtered = (await alice(root + "/posts?view=all&school=" + encodeURIComponent("依门大学"))).data;
  assert.ok(filtered.posts.some(item => item.id === alicePost));
  assert.ok(!filtered.posts.some(item => item.id === bobPost));
  assert.ok(filtered.posts.every(item => item.authorSchool === "依门大学"));

  // 搜索命中作者学校：搜「另一所大学」应能找到 bob 的帖子。
  const searched = (await alice(root + "/posts?view=all&q=" + encodeURIComponent("另一所大学"))).data;
  assert.ok(searched.posts.some(item => item.id === bobPost));
  assert.ok(!searched.posts.some(item => item.id === alicePost));
});

test("#195 同校筛选在服务端跨页，排除私密圈、待审及其他学校", async () => {
  const {env,alice,bob,carol} = await setup(["alice","bob","carol"]);
  for (const [who,school] of [[alice,"甲测试大学"],[bob,"乙测试大学"],[carol,"甲测试大学"]]) {
    assert.equal((await saveProfile(who,{school})).status,200);
  }
  const aliceId=(await alice()).data.user.id;
  const bobId=(await bob()).data.user.id;
  const carolId=(await carol()).data.user.id;
  const created=await carol(root+"/circles",{name:"甲测试大学私密圈",visibility:"private"});
  assert.equal(created.status,201);
  const circle=created.data.id;
  // 直接写入内存夹具，避免短时间批量发布触发与分页无关的限速。
  const put=(id,owner,index,scope=null,decision="allow")=>{
    const date=new Date(Date.UTC(2026,0,1,0,index)).toISOString();
    return env.DB.prepare(`INSERT INTO posts(id,type,title,author,author_name,owner,date,published,body,circle,decision)
      VALUES(?,'question',?,'member','虚构成员',?,?,?,'测试语料',?,?)`)
      .bind(id,id,owner,date,date,scope,decision).run();
  };
  for(let i=0;i<25;i++){
    put("qa-same-"+i,aliceId,i);
    put("qa-other-"+i,bobId,100+i);
  }
  for(let i=0;i<22;i++) put("qa-private-"+i,carolId,200+i,circle);
  put("qa-pending",aliceId,300,null,"review");

  const list=root+"/posts?view=question&sort=newest&limit=20";
  const filtered=list+"&school="+encodeURIComponent("甲测试大学");
  const first=await alice(filtered);
  assert.equal(first.status,200);
  assert.equal(first.data.posts.length,20);
  assert.ok(first.data.cursor);
  assert.ok(first.data.posts.every(p=>p.authorSchool==="甲测试大学"));
  const second=await alice(filtered+"&cursor="+encodeURIComponent(first.data.cursor));
  assert.equal(second.status,200);
  assert.equal(second.data.posts.length,5);
  assert.equal(second.data.cursor,null);
  const ids=[...first.data.posts,...second.data.posts].map(p=>p.id);
  assert.deepEqual(ids,Array.from({length:25},(_,i)=>"qa-same-"+(24-i)));
  const ordinary=await alice(list);
  assert.deepEqual(ordinary.data.posts.map(p=>p.id),Array.from({length:20},(_,i)=>"qa-other-"+(24-i)));
  const searched=await alice(filtered+"&q="+encodeURIComponent("甲测试大学"));
  assert.deepEqual(searched.data.posts.map(p=>p.id),ids.slice(0,20));

  // 圈主仍可看到自己圈内合格帖子；外部成员、访客不能借学校筛选看到它们。
  const ownerPage=await carol(filtered);
  assert.equal(ownerPage.status,200);
  assert.deepEqual(ownerPage.data.posts.map(p=>p.id),Array.from({length:20},(_,i)=>"qa-private-"+(21-i)));
  assert.ok(ownerPage.data.cursor);
  const ordinaryNext=await alice(list+"&cursor="+encodeURIComponent(ordinary.data.cursor));
  assert.deepEqual(ordinaryNext.data.posts.map(p=>p.id),
    [...Array.from({length:5},(_,i)=>"qa-other-"+(4-i)),...ids.slice(0,15)]);
  const guest=await client(env)(filtered);
  assert.equal(guest.status,401);
  const outsider=client(env,"new-test-account");
  assert.equal((await outsider(filtered)).status,403);
  assert.equal((await alice(root+"/posts/qa-private-21")).status,404);
});
