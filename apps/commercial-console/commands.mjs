const ID = (key,label,options={}) => ({key,label,type:'text',...options});
const NUM = (key,label,min=0,max=Number.MAX_SAFE_INTEGER) => ({key,label,type:'number',min,max});
const PICK = (key,label,choices) => ({key,label,type:'select',choices});
const JSONFIELD = (key,label,sample,as='object') => ({key,label,type:'json',sample,as});
const BOX = (key,label,options={}) => ({key,label,type:'textarea',...options});
const BOOL = (key,label) => ({key,label,type:'checkbox'});
const FILE = (key,label) => ({key,label,type:'file'});
const JSONFILE = (key,label,max=32768) => ({key,label,type:'json-file',maxBytes:max});
const PROJ=ID('projectId','项目 ID');
const VER=ID('versionId','版本 ID');
const REV=NUM('revision','当前修订号');
const BUILD=ID('buildSha256','构建 SHA-256',{pattern:'[0-9a-f]{64}',maxlength:64});
const REF=ID('evidenceRef','证据引用');
const LIST=ID('listingId','挂牌 ID');
const ORDER=ID('orderId','订单 ID');
const ARTIFACT=ID('artifactId','产物 ID');
const QA_RUN=ID('runId','采证作业 ID');
const RULE_ID=ID('rulesetId','规则版本');
const PLAN=ID('planId','制作方案 ID');
const RELEASE=ID('releaseId','放行申请 ID');
const EVIDENCE=ID('evidenceId','放行证据 ID');
const DESTINATION=ID('destination','目标标识，例如 douyin:app-id');
const COMMON=[PROJ,REV,VER];
const manage=['owner','operator','admin'];
const reviewers=['reviewer'];
const owners=['owner'];
const action=(id,title,summary,fields=[],options={})=>({id,title,summary,fields,...options});
const mut=(id,title,summary,fields=[],roles=manage,options={})=>action(id,title,summary,fields,{mutates:true,roles,...options});
const query=(id,title,summary,fields=[])=>action(id,title,summary,fields);
const gate=(capability)=>({gate:capability});
const scenarios={artifactSha256:'64 位小写十六进制摘要',reference:'受控证据引用',options:['A','B'],scenarios:[{id:'case-a',seed:1,initialSha256:'固定初态摘要',controlsSha256:'共同约束摘要',expected:'A',fixed:[{choice:'A',progress:3,evidenceSha256:'动作证据摘要'},{choice:'B',progress:0,evidenceSha256:'动作证据摘要'}],adaptive:{choice:'A',progress:3,evidenceSha256:'自适应证据摘要'}}]};
const ledgerExample={rulesetId:'版本化规则标识',sourceCommit:'源码提交摘要',objective:'玩法目标',unit:'净进展单位',coreLoop:'核心交互约束',reference:'受控引用',artifactSha256:'灰盒构建摘要',mode:'ORIGINAL',seeds:[{seed:1,scenario:'case-a',initialSha256:'固定初态摘要'}]};
const assessment={kind:'SCORED',evidenceSha256:'证据摘要',reference:'独立评审证据引用',reason:'裁决理由',scores:{depth:22,juice:23,flow:22,visual:21},gates:{},metrics:{idleWins:0,skillNetProgress:[4,5,6],randomNetProgress:[1,2,2],firstRewardSeconds:12}};

export const panes={
  production:{name:'生产',kicker:'PRODUCTION PIPELINE',description:'立项、版本承诺与裁决。验收记录必须对应同一个构建和规则版本。',scope:'独立评审证据按服务端检查。记录评审材料不等于浏览器探针已自动采集。',reads:['production.list','account.templates'],commands:[
    query('production.get','读取指定项目','使用完整项目 ID 查询当前版本、构建和评审历史。',[PROJ]),
    mut('production.intake','提交生产批次','提交完整候选及指定编码者。批次不会自动递补。',[ID('batchId','批次 ID'),ID('coderId','编码者 ID'),JSONFIELD('candidates','10 个提案（JSON 数组）',[],'array')]),
    mut('production.register_blueprint','将蓝图产物绑定到当前版本','先建立绑定，再进入灰盒评审；绑定会推进项目修订，不会代替灰盒、终评或试玩证据。',[...COMMON,ARTIFACT],manage,gate('blueprint')),
    mut('production.graybox','提交灰盒证据','条件相同的两种局势需要真实对照；不要写入占位证据。',[...COMMON,{...ID('automatedEvidenceId','已验证自动灰盒证据编号'),required:false},{...JSONFIELD('proof','人工灰盒证据（JSON，二选一）',scenarios),required:false}],reviewers),
    mut('production.lock_ledger','锁定制作账本','冻结目标、版本和固定种子。提交前核对全部证据。',[...COMMON,JSONFIELD('ledger','制作账本（JSON）',ledgerExample)],reviewers),
    mut('production.register_build','登记实际构建','只关联已有且已验收的执行任务或合规产物，二选一；不像执行器那样生成文件。',[...COMMON,{...ID('jobId','已完成的执行任务 ID'),required:false},{...ARTIFACT,required:false}],[...manage,'worker']),
    mut('production.quality','登记独立终评','此操作记录独立评审的证据与裁决依据，不自动生成真人试玩。',[...COMMON,BUILD,ID('rulesetId','规则版本'),{...ID('autoQaRunId','独立单关采证编号'),required:false},{...ID('campaignRunId','战役采证编号'),required:false},JSONFIELD('assessment','独立评审报告（JSON）',assessment)],reviewers),
    mut('production.decide','提交人工裁决','审核前确认同一项目、版本、构建、规则与评审记录。',[...COMMON,ID('qualityId','终评 ID'),BUILD,ID('rulesetId','规则版本'),PICK('decision','决定',[['SELF_USE','批准自用'],['LISTING','批准申请挂牌'],['REWORK','要求返工'],['KILL','淘汰']]),ID('subjectId','申报主体 ID（自用时填写）',{required:false}),BOX('reason','裁决理由')],owners),
    mut('production.promote_assembly','将签名组装包送入全新版本','只从已批准的原版本创建新版本。填入组装包的构建摘要；新版本必须重做实包验收与独立审批。',[...COMMON,ID('assemblyId','组装包 ID'),BUILD,BOX('changeNote','新版本变更说明')],owners,gate('assembly')),
    mut('production.start_rework','开启返工版本','保留历史裁决，仅从当前版本创建后续工作。',[...COMMON,BOX('changeNote','返工说明')])
  ]},
  blueprint:{name:'蓝图与产物',kicker:'DECLARATIVE ARTIFACTS',description:'将声明式蓝图编译为可复核产物。登记后另按生产版本审核。',scope:'只收经过限定的 JSON 蓝图或精确成功的网关任务 ID。不会执行用户脚本、外部 URL 或任意代码。获签编译产物不等于通过质量审计或正式发布。',reads:[],commands:[
    query('content.list','查看制作方案','查看冻结候选所绑定的制作方案和来源摘要。',[PROJ]),
    query('content.get','读取指定制作方案','读取具体关卡和绑定摘要。',[PROJ,PLAN]),
    mut('content.register','锁定声明式制作方案','只能选一个方案 JSON 或已核验成功的概念任务。候选、关卡和内容均由服务端验证。',[...COMMON,{...JSONFILE('plan','制作方案 JSON（最多 48 KiB）',49152),required:false},{...ID('gatewayJobId','已核验的概念网关任务'),required:false}],manage,gate('productionContent')),
    query('blueprint.list','查看项目蓝图产物','按项目 ID 查看产物与编译摘要。',[PROJ]),
    query('blueprint.get','读取产物元数据','查看编译产物的固定 ID、SHA-256 和来源摘要，不在此处运行用户内容。',[PROJ,ARTIFACT]),
    mut('blueprint.register','编译登记蓝图','选择一个蓝图文件、成功网关任务，或已锁定方案内的确切关卡。',[...COMMON,{...JSONFILE('blueprint','声明式 JSON 文件（最多 32 KiB）'),required:false},{...ID('gatewayJobId','已确认的网关任务 ID'),required:false},{...ID('contentPlanId','制作方案 ID'),required:false},{...ID('levelId','单关 ID（战役留空）'),required:false},BOOL('campaign','编译整个已锁定方案为零广告战役（至少三关）')],manage,gate('blueprint')),
    mut('blueprint.attach_delivery','登记已批准蓝图的交付包','只登记与当前已批准构建相符的签名包，不授予下载或发布权限。',[PROJ,ARTIFACT],owners,gate('blueprint'))
  ]},
  qa:{name:'实包采证',kicker:'SIGNED PLAYABLE QA',description:'用独立采集器验收当前签名构建。',scope:'技术证据只针对本构建。不能由浏览器采证代签真人评审，也不会发布作品。',reads:[],commands:[
    query('campaign.list','查看零广告战役采证','按项目查询整包、三关和成长链路的证据。',[PROJ]),
    query('campaign.get','查看战役采证回执状态','状态来自同构建且独立签名的采证，而不是单关验收。',[PROJ,QA_RUN]),
    mut('campaign.create','锁定整个战役的浏览器采证','绑定已签名多关制品和每关原始种子。',[PROJ,VER,BUILD,ARTIFACT],[...manage,...reviewers],gate('autoqa')),
    mut('campaign.retry','重采同一签名战役','只处理已认证的采集设备故障；最多三次，不允许换种子或重跑质量失败。',[PROJ,QA_RUN],[...manage,...reviewers],gate('autoqa')),
    mut('campaign.submit','提交独立战役回执','仅接收原始签名采证。新版本不得沿用单关证据或旧批准。',[PROJ,QA_RUN,JSONFILE('receipt','签名战役回执 JSON（最多 8 MiB）',8*1024*1024)],[...manage,...reviewers,'worker'],gate('autoqa')),
    query('autoqa.list','查看签名采证作业','按项目查询采证及历史结果。',[PROJ]),
    query('autoqa.get','查看指定作业状态','查看实际作业所绑定的版本、构建和技术结论。',[PROJ,QA_RUN]),
    query('autoqa.rework','查看技术整改项','读取同包签名采证的整改原因；不能提交替代通过声明。',[PROJ,QA_RUN]),
    mut('autoqa.create','锁定本构建的采证计划','采集器使用服务端预登记的种子。',[PROJ,VER,BUILD,RULE_ID,ARTIFACT],[...manage,...reviewers],gate('autoqa')),
    mut('autoqa.submit','提交独立采集器签名回执','只接受原始采集器 JSON；浏览器不会签发或改写证据。',[PROJ,QA_RUN,JSONFILE('receipt','签名采证回执 JSON（最多 8 MiB）',8*1024*1024)],[...manage,...reviewers,'worker'],gate('autoqa')),
    mut('repair.propose','运行有边界的自动修复','仅依据已签名技术失败，最多生成一个可验证候选。不能调低目标或跳过人工评审。',[PROJ,REV,QA_RUN],manage,gate('autoqa')),
    mut('repair.apply','把验证后的修复写入独立新版本','只在旧版独立终评已判整改后执行，保留旧记录与试验种子，不继承通过。',[...COMMON,ID('proposalId','修复候选 ID')],manage,gate('autoqa')),
    mut('autoqa.retry','申请同包重采','仅限已核验的采集设施故障；不能更换种子或刷质量分。',[PROJ,QA_RUN],[...manage,...reviewers],gate('autoqa'))
  ]},
  art:{name:'素材权利',kicker:'ARTWORK RIGHTS',description:'按项目版本与构建登记商业素材、独立复核和固定清单。',scope:'记录已有获准的权利证明；页面不生成授权、不是模型调用入口，也不代替商用许可。衍生素材需绑定已获准的锚点。',reads:[],commands:[
    query('assembly.list','读取签名组装包','查看同版本的真实素材组装记录。',[PROJ,VER,BUILD]),
    mut('assembly.get','下载明确获准的签名组装 ZIP','内部导出需要匹配本人、当前版本、组装包精确摘要和有效期。下载不是发布。',[PROJ,VER,BUILD,ID('assemblyId','组装包 ID')],owners,{gate:'assembly',packageDownload:true,transform:v=>({...v,download:true})}),
    mut('assembly.build','组装已授权素材','输入覆盖所有必需插槽的固定映射；生成独立摘要，不继承旧包审批。',[PROJ,VER,BUILD,ID('blueprintArtifactId','原签名蓝图产物 ID'),ID('artManifestSha256','已封存的素材清单 SHA-256',{pattern:'[0-9a-f]{64}'}),JSONFIELD('placements','插槽和素材 ID（JSON 数组）',[{slot:'cover',assetId:'素材 ID'}],'array')],manage,gate('assembly')),
    mut('assembly.get_promoted','下载独立复验批准后的新 ZIP','仅适用于新的已批准版本。服务端还会核对下载许可、权利与字节摘要。',[PROJ,VER,BUILD],owners,{gate:'assembly',packageDownload:true,transform:v=>({...v,download:true})}),
    query('art.list','查看素材与复核清单','读取指定版本和构建对应的可见元数据，不显示权利原文或图片字节。',[PROJ,VER,BUILD]),
    mut('art.register','登记素材权利记录','仅登记已获准的源文件或已成功的素材网关结果。选择文件或填写网关任务；不得同时提供。',[PROJ,VER,BUILD,PICK('purpose','类型',[['ART_ANCHOR','视觉锚点'],['ART_VARIANT','衍生素材']]),ID('rightsRef','已核实的权利证明引用'),{...ID('anchorId','已批准的锚点 ID（衍生素材）'),required:false},{...FILE('file','素材源图（最多 2 MiB）'),required:false,accept:'image/png,image/jpeg,image/webp',kind:'image'},{...ID('gatewayJobId','成功的素材任务 ID'),required:false},{...ID('filename','网关文件名（文件上传留空）'),required:false},{...ID('sha256','网关文件 SHA-256（文件上传留空）',{pattern:'[0-9a-f]{64}',maxlength:64}),required:false}],manage,gate('art')),
    mut('art.review','提交独立素材复核','按当前构建和当前修订核对权利、用途与衍生关系。本操作只登记当前角色的意见。',[PROJ,VER,BUILD,ID('assetId','素材 ID'),REV,PICK('decision','复核决定',[['APPROVE','认可'],['REJECT','拒绝']]),BOX('reason','依据')],[...owners,...reviewers],gate('art')),
    mut('art.manifest','锁定素材清单','只纳入确认合规的素材 ID。生成清单不表示发布、付款或渠道受理。',[PROJ,VER,BUILD,JSONFIELD('assetIds','获准素材 ID 数组',[],'array')],owners,gate('art'))
  ]},
  runner:{name:'执行节点',kicker:'RUNNER CONTROL',description:'注册受控工作节点，查看租约、任务与可核对的结果。',scope:'仅内置任务。节点凭据和租约令牌不在浏览器展示；不接收外部客户上传的脚本。',reads:['runner.list'],commands:[
    query('runner.get','读取任务','按任务 ID 查看状态。',[ID('jobId','任务 ID')]),
    mut('runner.register','登记执行节点','节点必须对应当事租户已获权的工作者。',[ID('runnerId','执行节点 ID'),ID('workerUserId','工作者 ID')],manage,gate('runner')),
    mut('runner.enqueue','派发内置探针','只提交内置灰盒探针；不执行文本、外部 URL 或租户脚本。输入绑定指定版本。',[ID('jobId','任务 ID'),PROJ,VER,BUILD,NUM('seed','测试种子',0,2147483647)],manage,{gate:'runner',transform:values=>({jobId:values.jobId,trust:'builtin',input:{kind:'graybox-probe',projectId:values.projectId,versionId:values.versionId,buildSha256:values.buildSha256,seed:values.seed}})}),
    mut('runner.fence','撤销节点当前租约','提升节点代次，现有租约将失效；可同时停用该节点。',[ID('runnerId','执行节点 ID'),BOOL('disable','同时停用节点')],manage,gate('runner'))
  ]},
  stream:{name:'私有试玩',kicker:'PRIVATE STAGING PLAY',description:'使用指定版本、构建和私有授权启动内置试玩。',scope:'仅当前租户的受准构建可以打开。画面按服务端回执显示，不代表公网流化服务、抖音真机或渠道上线已验收。',reads:[],commands:[
    mut('stream.open','开始私有试玩','为当前账号开启一个短期画面会话。不公开链接、不上传外部游戏源码。',[PROJ,{...VER,required:false},BUILD,{...PICK('scenario','试玩局势',[['A','A · 短程供能'],['B','B · 隔断航线']]),required:false}],null,{gate:'stream',streamOpen:true})
  ]},
  release:{name:'发布放行',kicker:'RELEASE AUTHORITY',description:'按具体版本、目的地和证据申请放行，独立审批及撤销。',scope:'放行记录是项目的内部授权凭据，不会上传构建、替代渠道受理或执行公开生产部署。',reads:[],commands:[
    query('release.list','读取项目的放行申请','按项目查看审核、证据和当前有效状态。',[PROJ]),
    query('release.status','核对单项放行','按放行申请 ID 读取当下有效状态；历史批准不等于仍有效。',[RELEASE]),
    mut('release.recordEvidence','登记放行证据','只登记获准验证的证明引用、摘要及具体目的地，不上传个人证明原文。',[PROJ,VER,BUILD,PICK('kind','证据类别',[['ARTWORK_RIGHTS','素材权利'],['DEVICE_DOUYIN','抖音真机'],['EXTERNAL_EXECUTION','外租户执行'],['PROVIDER_SETTLEMENT','签约机构清分']]),DESTINATION,ID('reference','权威证明引用'),ID('digest','证据 SHA-256',{pattern:'[0-9a-f]{64}',maxlength:64})],[...manage,...reviewers],gate('release')),
    mut('release.propose','申请指定目的地放行','按目标收齐前置证据；提交申请不是审批或部署。',[PROJ,VER,BUILD,PICK('scope','目标范围',[['INTERNAL_H5','内部 H5'],['DOUYIN','抖音'],['EXTERNAL_TENANT','外部租户'],['MARKETPLACE','交易市场']]),DESTINATION,JSONFIELD('evidenceIds','证据 ID 数组（内部 H5 可用 []）',[],'array')],manage,gate('release')),
    mut('release.approve','提交本人审批','两位符合条件的不同身份须分别审批。提交本人意见不会代替对方签字。',[RELEASE,REV,BOX('reason','批准依据')],[...owners,...reviewers],gate('release')),
    mut('release.revoke','撤销已登记的放行','即使停止新放行，负责人或审计员仍可撤销已有决定。不会自动撤回渠道已传播的内容。',[RELEASE,REV,BOX('reason','撤销理由')],['owner','auditor']),
    mut('release.revokeEvidence','撤销已登记的证据','撤销会使依赖此项的放行资格需要重新核对。',[EVIDENCE,BOX('reason','撤销理由')],['owner','auditor'])
  ]},
  delivery:{name:'交割与材料',kicker:'DELIVERY & MATERIALS',description:'先记授权，再读材料。交付许可与外部受理相互独立。',scope:'交付记录不自动授予站外发布资格。凭据、源码、证件原文不在通用记录视图里显示。',reads:[],commands:[
    query('delivery.list','查看交付授权','按完整项目 ID 查看范围和授权回执。',[PROJ]),
    query('materials.list','查看材料清单','按完整项目 ID 查看材料，无回执不显示已签发。',[PROJ]),
    mut('delivery.register','登记已审核的交付文件','选择确切批准构建下的文件；服务端仍须按权威材料清单核验内容和用途。',[PROJ,BUILD,PICK('kind','交付类别',[['FULL_PROJECT','完整工程'],['PLAYABLE_PACKAGE','可玩构建'],['SOURCE_EXCERPT','源码节选']]),FILE('file','已审核文件（最多 2 MiB）'),{...ID('sourceSnapshotSha256','源码快照 SHA-256（工程及节选）'),required:false},{...NUM('sourceLineCount','完整源码行数（节选）',2,2000000),required:false},{...JSONFIELD('sourceRanges','源码节选行范围（JSON 数组）',[{start:1,end:30}],'array'),required:false}],owners,gate('delivery')),
    mut('delivery.grant','授予同租户交付访问','请核对当事人、具体构建、用途和授权对象。签发授权不等于已下载。',[PROJ,BUILD,ID('artifactId','交付文件 ID'),ID('recipientTenantId','接收人租户 ID'),ID('recipientUserId','接收人账号 ID'),PICK('purpose','授权用途',[['OWNER_EXPORT','所有者导出'],['AUTHORIZED_BUILD','授权构建'],['AUTHORIZED_HANDOFF','授权交接'],['INTERNAL_REVIEW','内部复核'],['SUBMISSION_PREP','准备提交']]),{...NUM('ttlMs','有效期（毫秒）',1000,86400000),required:false}],owners,gate('delivery')),
    mut('delivery.revoke','撤销交付授权','撤销只影响后续访问，不能收回接收方已经获取的字节。',[ID('grantId','授权 ID'),BOX('reason','撤销理由',{maxlength:500})],owners,gate('delivery')),
    mut('delivery.download','领取获授权的文件','服务端会按当前身份、构建和短期授权核对。确认会消耗该授权的一次领取机会。',[ID('grantId','授权 ID')],null,{gate:'delivery',download:true}),
    mut('materials.register','登记材料文件','上传当前批准构建的材料；只完成摘要与版本绑定，不代表申报通过。',[PROJ,BUILD,PICK('type','材料类别',[['PLAY_SCREENSHOTS','试玩截图'],['USER_MANUAL','使用手册'],['SOFTWARE_INFO','软件信息'],['ASSET_LICENSES','资产许可'],['PRIVACY_NOTICE','隐私说明'],['USER_TERMS','使用条款']]),FILE('file','材料文件（最多 2 MiB）')],manage,gate('materials')),
    mut('materials.prepare','生成材料核对清单','只汇总同一构建的登记材料，不代表已经外部提交。',[PROJ,BUILD,JSONFIELD('inputs','材料引用（JSON 数组）',[{type:'USER_MANUAL',artifactId:'材料文件 ID'}],'array')],manage,gate('materials'))
  ]},
  buyer:{name:'买家试玩',kicker:'LICENSED BUYER PREVIEW',description:'查看获授权的公开短片、开启指定挂牌的买家试玩。',scope:'最多 45 秒净试玩。掉线或缺少隔离节点的可核验画面时停表。只接收经过校验的光栅画面，不传源码。',reads:[],commands:[
    mut('buyerpreview.open','申请买家私有试玩','绑定当前账号、挂牌与专用访问证明，不向机构扣款。按业务键只占用一次额度。',[LIST,ID('proofRef','已授权的买家证明引用')],['owner','buyer'],{gate:'buyerPreview',buyerOpen:true}),
    mut('buyerpreview.publish_clip','登记已授权的公开预告','仅允许同挂牌、同版本、经核验权利的只读预告。未核验的外部素材不会公开。',[LIST,ID('licenseRef','已核验的公开使用授权引用')],owners,gate('buyerPreview'))
  ]},
  market:{name:'资产交易',kicker:'ASSET MARKET',description:'独占挂牌、占单和版本绑定的交接。查看权利、款项与平台换主是否分别确认。',scope:'界面不发起站外付款。创建支付指令只会登记一条待处理记录；不表示已扣款、已到账、权利生效或渠道受理。',reads:['market.list'],commands:[
    query('market.status','读取挂牌或订单','分别填写挂牌或订单 ID；不能同时填写。',[{...LIST,required:false},{...ORDER,required:false}]),
    mut('market.publish','申请发布挂牌','仅限已核验的版本与权利证据。确认后提交平台内部挂牌申请。',[PROJ,BUILD,REF],owners,gate('market')),
    mut('market.delist','撤下挂牌','取消后续占单。若存在未决订单或资金状态，服务端须拒绝。',[LIST,REV],owners,gate('market')),
    mut('market.lock','申请锁定挂牌','只提交占单，不发起支付。请核对挂牌版本和已获批准的证据。',[LIST,REV,REF],['buyer','owner','admin'],gate('market')),
    mut('market.contract','登记合同证据','提交已获准使用的证据引用；这不是界面代为签署合同。',[ORDER,REV,REF],['buyer',...manage],gate('market')),
    mut('market.confirm','登记当事方确认','仅代表当前获权主体确认本次交接。',[ORDER,REV],['buyer',...manage],gate('market')),
    mut('market.transfer','申请平台换主','不可与资金到账、合同生效或渠道批准混为一谈。确认订单与修订。',[ORDER,REV],owners,gate('market')),
    mut('market.payment','登记支付待处理指令','只登记待处理状态，不向支付机构发送或转移资金。',[ORDER,REV,PICK('kind','指令类型',[['COLLECT','收款待处理'],['SELLER','卖方款项待处理'],['PLATFORM','平台费用待处理'],['WARRANTY_HOLD','质保冻结待处理'],['WARRANTY_RELEASE','质保释放待处理'],['REFUND','退款待处理']])],['buyer','owner'],gate('market')),
    mut('market.cancel','申请取消订单','取消不等于退款。待核实款项保持待处理。',[ORDER,REV,REF],['buyer',...manage],gate('market')),
    mut('market.close','关闭已解决订单','仅在权利和资金凭据齐备且服务允许的状态下关闭。',[ORDER,REV],owners,gate('market'))
  ]},
  billing:{name:'积分账本',kicker:'CREDITS LEDGER',description:'区分余额、预留、结算、释放及回执。所有金额为平台积分单位。',scope:'积分账本不代表银行或支付平台余额。真实收款和支付机构签约不由这个页面执行。',reads:['billing.balance','billing.ledger'],commands:[
    mut('billing.credit','登记积分入账','需要管理权限与服务端启用入账能力。请填写真实可追踪的依据，不接收直接付款。',[NUM('amount','积分',1),ID('reference','入账依据')],owners,gate('billingCredit')),
    mut('billing.reserve','预留积分','只根据服务端回执显示预留结果。',[NUM('amount','积分',1),ID('reference','业务引用')],manage),
    mut('billing.settle','结算已预留积分','确认结算的是指定预留，不进行站外支付。',[ID('reservationId','预留 ID')],manage),
    mut('billing.release','释放积分预留','仅释放指定且仍可释放的预留。',[ID('reservationId','预留 ID')],manage),
    query('vault.list','读取密钥记录','只能读取凭据 ID、供应商及别名，不能读取密钥。'),
    mut('vault.set','存入供应商凭据','需要已配置的加密保险箱。密钥不会回显，不会触发模型调用。',[ID('provider','已配置的供应商'),ID('name','凭据别名'),{...ID('secret','密钥',{maxlength:4096}),type:'password'}],owners,gate('byok')),
    mut('vault.remove','移除供应商凭据','立即移除指定凭据。已完成调用的历史账目不受影响。',[ID('credentialId','凭据 ID')],owners,gate('byok'))
  ]}
};

export const labels={
  tenantAuth:'租户鉴权',runner:'执行节点',byok:'自带模型密钥',delivery:'授权交付',materials:'材料登记',market:'资产交易',
  providerReceipts:'机构回执',billing:'积分账本',billingCredit:'管理入账',provider:'外部机构',payments:'外部支付',
  production:'生产评审',externalTenants:'外部租户',externalSandbox:'外租户隔离池',unity:'Unity 构建',media:'媒体制作',
  liveModel:'真实模型调用',livePayment:'真实收付款',productionDeployment:'生产部署',
  blueprint:'声明式蓝图编译',productionContent:'制作方案',autoqa:'独立实包采证',assembly:'真实素材组装',buyerPreview:'外部买家试玩',storefront:'公开商城',tenantEnrollment:'受控租户开通',oidc:'OIDC 受信身份',art:'素材权利复核',stream:'私有试玩画面',release:'发布放行'
};
export const enableFor=(command,role,capabilities={})=>{
  if (command.roles&&!command.roles.includes(role)) return false;
  if (command.gate&&capabilities[command.gate]!==true) return false;
  return true;
};
