import {useSiteLocale} from "../../ui";
export function Flow(){const zh=useSiteLocale().locale==="zh";return (<>
<svg className="flow-svg" xmlns="http://www.w3.org/2000/svg" width="2304" height="1272" viewBox="0 0 2304 1272" role="img" aria-labelledby="title description" fontFamily="Inter, 'PingFang SC', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif" strokeLinecap="round" strokeLinejoin="round" >
<title id="title">{zh ? "UEP Skill 优化流程" : "UEP skill optimization"}</title><desc id="description">{zh ? "用户在工作台准备实验并授权，外部 Agent 通过 UEP Skill 领取任务、用训练题优化副本。锁定版本后同条件测试，工作台汇总成绩。只有用户另行确认，才会备份并更新原版。" : "Authorize a plan, train on a copy and compare frozen versions. Review external scores and confirm separately before applying."}</desc>
<rect x="0" y="0" width="2304" height="1272" rx="0" fill="#FFFFFF"/>
<g id="header">
<g id="uep-fold" transform="translate(72 33) scale(3.75)">
<path d="M3 8.4 7 10.7V15L12 17.9 17 15V10.7L21 8.4V17.3L12 22.5 3 17.3Z M6 5.4 12 1.9 18 5.4 14.4 7.5 12 6.1 9.6 7.5Z" fill="#000"/>
</g>
<text x="177" y="103" textAnchor="start" fontSize="68" fontWeight="700" fill="#191D22" letterSpacing="-2">UEP</text>
<path d="M354 51 L354 106" fill="none" stroke="#D8DFE5" strokeWidth="3"/>
<text x="396" y="100" textAnchor="start" fontSize="56" fontWeight="700" fill="#191D22" letterSpacing="-0.6">{zh ? "Skill 优化流程" : "Skill optimization"}</text>
<circle cx="1640" cy="80" r="12" fill="#3097F9"/>
<text x="1670" y="93" textAnchor="start" fontSize="35" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "你和 UEP 工作台" : "Workbench"}</text>
<circle cx="2014" cy="80" r="12" fill="#F58236"/>
<text x="2044" y="93" textAnchor="start" fontSize="35" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "外部 Agent" : "Agent"}</text>
<path d="M80 151 L2224 151" fill="none" stroke="#E6EBEF" strokeWidth="2.4"/>
</g>
<g id="flow">
<path d="M684 526 L856 526 M833 512.89 L856 526 L833 539.11" fill="none" stroke="#626971" strokeWidth="4.4"/>
<path d="M1448 526 L1620 526 M1597 512.89 L1620 526 L1597 539.11" fill="none" stroke="#626971" strokeWidth="4.4"/>
<path d="M1916 665 L1916 711 M1929.11 688 L1916 711 L1902.89 688" fill="none" stroke="#F58236" strokeWidth="4.4"/>
<path d="M1620 850 L1448 850 M1471 863.11 L1448 850 L1471 836.89" fill="none" stroke="#626971" strokeWidth="4.4"/>
<path d="M856 850 L684 850 M707 863.11 L684 850 L707 836.89" fill="none" stroke="#626971" strokeWidth="4.4"/>
</g>
<g id="step-1">
<circle cx="235" cy="224" r="28" fill="#3097F9"/>
<text x="235" y="237" textAnchor="middle" fontSize="35" fontWeight="700" fill="#FFFFFF" letterSpacing="0">1</text>
<text x="281" y="242" textAnchor="start" fontSize="48" fontWeight="700" fill="#191D22" letterSpacing="0">{zh ? "选择优化目标" : "Choose a skill"}</text>
<text x="388" y="306" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "连接被测 Agent，选好 Skill" : "Connect the target agent"}</text>
<text x="388" y="358" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "选择历史对话，导入或复用题库" : "Select sessions and a benchmark"}</text>
</g>
<g id="step-2">
<circle cx="999" cy="224" r="28" fill="#3097F9"/>
<text x="999" y="237" textAnchor="middle" fontSize="35" fontWeight="700" fill="#FFFFFF" letterSpacing="0">2</text>
<text x="1045" y="242" textAnchor="start" fontSize="48" fontWeight="700" fill="#191D22" letterSpacing="0">{zh ? "确认实验计划" : "Review the plan"}</text>
<text x="1152" y="306" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "核对答题模型和优化算法" : "Check model and algorithm"}</text>
<text x="1152" y="358" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "工作台生成提示词，你授权运行" : "Approve the generated prompt"}</text>
</g>
<g id="step-3">
<circle cx="1734.5" cy="224" r="28" fill="#F58236"/>
<text x="1734.5" y="237" textAnchor="middle" fontSize="35" fontWeight="700" fill="#FFFFFF" letterSpacing="0">3</text>
<text x="1780.5" y="242" textAnchor="start" fontSize="48" fontWeight="700" fill="#191D22" letterSpacing="0">{zh ? "外部 Agent 接手" : "Agent takes over"}</text>
<text x="1916" y="306" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "收到你发来的提示词后" : "Send the prompt to your agent"}</text>
<text x="1916" y="358" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "它通过 UEP Skill 领取任务" : "It claims the plan via UEP Skill"}</text>
</g>
<g id="workbench" transform="matrix(1 0.24 -0.66 0.8 257.74 405.44)">
<rect x="5" y="9" width="378" height="178" rx="11" fill="#ECF0F3" stroke="#899099" strokeWidth="3"/>
<rect x="0" y="0" width="378" height="178" rx="11" fill="#FFFFFF" stroke="#899099" strokeWidth="3.2"/>
<path d="M11 1.6H367Q376.4 1.6 376.4 11V32H1.6V11Q1.6 1.6 11 1.6" fill="#F2F5F7"/>
<path d="M1 32 L377 32" fill="none" stroke="#BCC3C9" strokeWidth="2.7"/>
<circle cx="20" cy="16.2" r="5" fill="#899099"/>
<circle cx="38" cy="16.2" r="5" fill="#899099"/>
<circle cx="56" cy="16.2" r="5" fill="#899099"/>
<path d="M94 32 L94 177" fill="none" stroke="#BCC3C9" strokeWidth="2.8"/>
<rect x="12" y="47" width="70" height="23" rx="5" fill="#E5F2FF"/>
<rect x="21" y="56" width="46" height="5" rx="2.5" fill="#3097F9"/>
<rect x="18" y="84" width="51" height="4" rx="2" fill="#BCC3C9"/>
<rect x="18" y="101" width="41" height="4" rx="2" fill="#BCC3C9"/>
<rect x="18" y="118" width="55" height="4" rx="2" fill="#BCC3C9"/>
<rect x="18" y="135" width="36" height="4" rx="2" fill="#BCC3C9"/>
<rect x="115" y="49" width="88" height="7" rx="3.5" fill="#899099"/>
<path d="M142 96 L314 96" fill="none" stroke="#BCC3C9" strokeWidth="3"/>
<rect x="117" y="76" width="49" height="39" rx="6" fill="#FFFFFF" stroke="#899099" strokeWidth="3.2"/>
<rect x="128" y="85" width="27" height="16" rx="3" fill="#F5F7F9" stroke="#899099" strokeWidth="2.5"/>
<path d="M136 106 L147 106" fill="none" stroke="#899099" strokeWidth="2.5"/>
<rect x="207" y="76" width="49" height="39" rx="6" fill="#FFFFFF" stroke="#899099" strokeWidth="3.2"/>
<path d="M225 88 l-7 8 7 7 M238 88 l7 8 -7 7" fill="none" stroke="#899099" strokeWidth="2.9"/>
<rect x="297" y="76" width="49" height="39" rx="6" fill="#E5F2FF" stroke="#3097F9" strokeWidth="3.2"/>
<path d="M309 97 l9 9 15 -21" fill="none" stroke="#3097F9" strokeWidth="4.6"/>
<rect x="115" y="136" width="92" height="5" rx="2.5" fill="#899099"/>
<rect x="115" y="150" width="67" height="4" rx="2" fill="#BCC3C9"/>
<rect x="290" y="134" width="66" height="25" rx="6" fill="#3097F9"/>
<path d="M310 146.5 L335 146.5" fill="none" stroke="#FFFFFF" strokeWidth="3.5"/>
</g>
<g id="plan-and-authorization" transform="matrix(1.02 0.2448 -0.6732 0.8160000000000001 1024.2348 403.3328)">
<rect x="16" y="18" width="355" height="169" rx="6" fill="#F1F4F6" stroke="#899099" strokeWidth="3.05"/>
<rect x="8" y="9" width="355" height="169" rx="6" fill="#FAFBFC" stroke="#899099" strokeWidth="3.05"/>
<rect x="0" y="0" width="355" height="169" rx="6" fill="#FFFFFF" stroke="#899099" strokeWidth="3.05"/>
<rect x="27" y="23" width="137" height="10" rx="5" fill="#B8DAFC"/>
<rect x="27" y="47" width="25" height="25" rx="3" fill="#FFFFFF" stroke="#BCC3C9" strokeWidth="2.8"/>
<path d="M31 58 l9 9 15 -21" fill="none" stroke="#3097F9" strokeWidth="4.7"/>
<rect x="72" y="56" width="122" height="5" rx="2.5" fill="#899099"/>
<rect x="27" y="87" width="25" height="25" rx="3" fill="#FFFFFF" stroke="#BCC3C9" strokeWidth="2.8"/>
<path d="M31 98 l9 9 15 -21" fill="none" stroke="#3097F9" strokeWidth="4.7"/>
<rect x="72" y="96" width="104" height="5" rx="2.5" fill="#BCC3C9"/>
<rect x="27" y="127" width="25" height="25" rx="3" fill="#FFFFFF" stroke="#BCC3C9" strokeWidth="2.8"/>
<path d="M31 138 l9 9 15 -21" fill="none" stroke="#3097F9" strokeWidth="4.7"/>
<rect x="72" y="136" width="131" height="5" rx="2.5" fill="#BCC3C9"/>
<path d="M246 80 V62 A31 31 0 0 1 308 62 V80" fill="none" stroke="#3097F9" strokeWidth="5.5"/>
<rect x="230" y="77" width="94" height="65" rx="10" fill="#E5F2FF" stroke="#3097F9" strokeWidth="3.3"/>
<circle cx="277" cy="104" r="9" fill="#3097F9"/>
<path d="M277 108 L277 120" fill="none" stroke="#3097F9" strokeWidth="5.6"/>
</g>
<g id="agent-receives-prompt" transform="matrix(1 0.24 -0.66 0.8 1785.74 405.44)">
<rect x="5" y="9" width="378" height="178" rx="11" fill="#ECF0F3" stroke="#899099" strokeWidth="3"/>
<rect x="0" y="0" width="378" height="178" rx="11" fill="#FFFFFF" stroke="#899099" strokeWidth="3.2"/>
<path d="M11 1.6H367Q376.4 1.6 376.4 11V32H1.6V11Q1.6 1.6 11 1.6" fill="#FFF0E5"/>
<path d="M1 32 L377 32" fill="none" stroke="#BCC3C9" strokeWidth="2.7"/>
<circle cx="20" cy="16.2" r="5" fill="#899099"/>
<circle cx="38" cy="16.2" r="5" fill="#899099"/>
<circle cx="56" cy="16.2" r="5" fill="#899099"/>
<path d="M26 57l18 13-18 13M55 83h28" fill="none" stroke="#F58236" strokeWidth="5.6"/>
<rect x="102" y="68" width="84" height="5" rx="2.5" fill="#899099"/>
<rect x="27" y="106" width="160" height="5" rx="2.5" fill="#BCC3C9"/>
<rect x="27" y="126" width="119" height="5" rx="2.5" fill="#BCC3C9"/>
<rect x="27" y="146" width="67" height="5" rx="2.5" fill="#BCC3C9"/>
<rect x="221" y="58" width="125" height="96" rx="13" fill="#FFF0E5"/>
<path d="M249 107 L319 76 L297 136 L279 116 L319 76 L267 113Z" fill="#FFFFFF" stroke="#F58236" strokeWidth="3.6"/>
<path d="M267 113L269 132L280 117L319 76Z" fill="#FFD8B9" stroke="#F58236" strokeWidth="3.3"/>
</g>
<g id="training-on-a-copy" transform="matrix(1.04 0.2496 -0.6864 0.8320000000000001 1759.4712 715.2447999999999)">
<path d="M113 70H184 Q197 70 197 57 V27 Q197 18 206 18 H243 M197 57V157Q197 168 208 168H242 M197 93H242" fill="none" stroke="#899099" strokeWidth="3.35"/>
<path d="M241 168H95Q83 168 83 156V129" fill="none" stroke="#F58236" strokeWidth="5.4"/>
<path d="M70 141L83 127 96 141" fill="none" stroke="#F58236" strokeWidth="5.4"/>
<circle cx="197" cy="93" r="9.5" fill="#F58236"/>
<rect x="11" y="27" width="130" height="91" rx="6" fill="#EEF1F3" stroke="#899099" strokeWidth="3"/>
<rect x="4" y="19" width="130" height="91" rx="6" fill="#FFFFFF" stroke="#899099" strokeWidth="3.15"/>
<rect x="21" y="36" width="58" height="6" rx="3" fill="#899099"/>
<rect x="21" y="55" width="84" height="4.6" rx="2.3" fill="#BCC3C9"/>
<rect x="21" y="70" width="59" height="4.6" rx="2.3" fill="#BCC3C9"/>
<rect x="21" y="85" width="49" height="4.6" rx="2.3" fill="#BCC3C9"/>
<path d="M93 70l21 21 M114 70L93 91" fill="none" stroke="#F58236" strokeWidth="4.8"/>
<rect x="235" y="-8" width="139" height="52" rx="8" fill="#FFFFFF" stroke="#899099" strokeWidth="3"/>
<rect x="248" y="5" width="26" height="26" rx="4" fill="#FFF0E5" stroke="#FFB57D" strokeWidth="2.4"/>
<path d="M255 18 L267 18" fill="none" stroke="#F58236" strokeWidth="3.5"/>
<path d="M261 12 L261 24" fill="none" stroke="#F58236" strokeWidth="3.5"/>
<rect x="287" y="8" width="63" height="5" rx="2.5" fill="#899099"/>
<rect x="287" y="22" width="42" height="4" rx="2" fill="#BCC3C9"/>
<rect x="235" y="67" width="139" height="52" rx="8" fill="#FFFFFF" stroke="#899099" strokeWidth="3"/>
<rect x="248" y="80" width="26" height="26" rx="4" fill="#FFF0E5" stroke="#FFB57D" strokeWidth="2.4"/>
<path d="M255 93 L267 93" fill="none" stroke="#F58236" strokeWidth="3.5"/>
<path d="M261 87 L261 99" fill="none" stroke="#F58236" strokeWidth="3.5"/>
<rect x="287" y="83" width="52" height="5" rx="2.5" fill="#899099"/>
<rect x="287" y="97" width="62" height="4" rx="2" fill="#BCC3C9"/>
<rect x="235" y="142" width="139" height="52" rx="8" fill="#FFFFFF" stroke="#F58236" strokeWidth="3"/>
<rect x="248" y="155" width="26" height="26" rx="4" fill="#F58236" stroke="#F58236" strokeWidth="2.4"/>
<path d="M254 168l5 5 10 -12" fill="none" stroke="#FFFFFF" strokeWidth="3.7"/>
<rect x="287" y="158" width="66" height="5" rx="2.5" fill="#899099"/>
<rect x="287" y="172" width="40" height="4" rx="2" fill="#BCC3C9"/>
</g>
<g id="paired-test-results" transform="matrix(1 0.24 -0.66 0.8 1021.74 729.44)">
<rect x="5" y="9" width="378" height="178" rx="6" fill="#EEF1F3" stroke="#899099" strokeWidth="3.05"/>
<rect x="0" y="0" width="378" height="178" rx="6" fill="#FFFFFF" stroke="#899099" strokeWidth="3.05"/>
<rect x="22" y="18" width="334" height="142" rx="3" fill="#FFFFFF" stroke="#BCC3C9" strokeWidth="2.75"/>
<rect x="23.5" y="19.5" width="331" height="32" rx="0" fill="#E5F2FF"/>
<path d="M22 52 L356 52" fill="none" stroke="#BCC3C9" strokeWidth="2.5"/>
<path d="M22 88 L356 88" fill="none" stroke="#BCC3C9" strokeWidth="2.5"/>
<path d="M22 124 L356 124" fill="none" stroke="#BCC3C9" strokeWidth="2.5"/>
<path d="M112 18 L112 160" fill="none" stroke="#BCC3C9" strokeWidth="2.5"/>
<path d="M234 18 L234 160" fill="none" stroke="#BCC3C9" strokeWidth="2.5"/>
<rect x="38" y="32" width="38" height="5" rx="2.5" fill="#899099"/>
<rect x="132" y="32" width="54" height="5" rx="2.5" fill="#167FDA"/>
<rect x="254" y="32" width="54" height="5" rx="2.5" fill="#167FDA"/>
<rect x="38" y="67.5" width="45" height="5" rx="2.5" fill="#899099"/>
<rect x="132" y="66.4" width="55" height="7.2" rx="3.6" fill="#A8B1BC"/>
<rect x="254" y="66.4" width="74" height="7.2" rx="3.6" fill="#3097F9"/>
<rect x="38" y="103.5" width="58" height="5" rx="2.5" fill="#899099"/>
<rect x="132" y="102.4" width="74" height="7.2" rx="3.6" fill="#A8B1BC"/>
<rect x="254" y="102.4" width="66" height="7.2" rx="3.6" fill="#3097F9"/>
<rect x="38" y="139.5" width="33" height="5" rx="2.5" fill="#899099"/>
<rect x="132" y="138.4" width="48" height="7.2" rx="3.6" fill="#A8B1BC"/>
<rect x="254" y="138.4" width="82" height="7.2" rx="3.6" fill="#3097F9"/>
</g>
<g id="review-and-apply" transform="matrix(1.049 0.25176 -0.69234 0.8392 258.35726 715.72856)">
<rect x="6" y="39" width="212" height="132" rx="4" fill="#EDF0F3" stroke="#899099" strokeWidth="3"/>
<rect x="0" y="30" width="212" height="132" rx="4" fill="#FFFFFF" stroke="#899099" strokeWidth="3"/>
<rect x="20" y="53" width="74" height="6" rx="3" fill="#899099"/>
<rect x="20" y="73" width="108" height="4.6" rx="2.3" fill="#BCC3C9"/>
<rect x="20" y="93" width="139" height="4.6" rx="2.3" fill="#BCC3C9"/>
<rect x="20" y="113" width="99" height="4.6" rx="2.3" fill="#BCC3C9"/>
<rect x="20" y="133" width="72" height="4.6" rx="2.3" fill="#BCC3C9"/>
<g id="diff" transform="translate(127 0)">
<path d="M6 11H207L250 49V179H6Z" fill="#EDF0F3" stroke="#899099" strokeWidth="3"/>
<path d="M0 2H201L244 40V170H0Z" fill="#FFFFFF" stroke="#899099" strokeWidth="3.15"/>
<path d="M201 3V40H243" fill="#F0F3F5" stroke="#899099" strokeWidth="3.1"/>
<rect x="20" y="25" width="111" height="6" rx="3" fill="#899099"/>
<rect x="17" y="55" width="210" height="30" rx="4" fill="#F0F2F4"/>
<rect x="17" y="91" width="210" height="30" rx="4" fill="#E5F2FF"/>
<path d="M29 70 L46 70" fill="none" stroke="#899099" strokeWidth="4.3"/>
<path d="M29 106 L46 106" fill="none" stroke="#3097F9" strokeWidth="4.5"/>
<path d="M37.5 97.5 L37.5 114.5" fill="none" stroke="#3097F9" strokeWidth="4.5"/>
<rect x="62" y="67" width="115" height="5.5" rx="2.75" fill="#899099"/>
<rect x="62" y="103" width="144" height="6" rx="3" fill="#3097F9"/>
<rect x="21" y="139" width="96" height="4.5" rx="2.25" fill="#BCC3C9"/>
</g>
</g>
<g id="step-4">
<circle cx="1715" cy="1045" r="28" fill="#F58236"/>
<text x="1715" y="1058" textAnchor="middle" fontSize="35" fontWeight="700" fill="#FFFFFF" letterSpacing="0">4</text>
<text x="1761" y="1063" textAnchor="start" fontSize="48" fontWeight="700" fill="#191D22" letterSpacing="0">{zh ? "用训练题优化副本" : "Train a copy"}</text>
<text x="1916" y="1127" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "被测 Agent 答题，评分器打分" : "Score training attempts"}</text>
<text x="1916" y="1179" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "外部 Agent 反复修改副本并定稿" : "Revise and freeze a version"}</text>
</g>
<g id="step-5">
<circle cx="999" cy="1045" r="28" fill="#3097F9"/>
<text x="999" y="1058" textAnchor="middle" fontSize="35" fontWeight="700" fill="#FFFFFF" letterSpacing="0">5</text>
<text x="1045" y="1063" textAnchor="start" fontSize="48" fontWeight="700" fill="#191D22" letterSpacing="0">{zh ? "对比新旧版本" : "Test both sides"}</text>
<text x="1152" y="1127" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "锁定版本后，用同一套测试题对比" : "Use the same held-out tasks"}</text>
<text x="1152" y="1179" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "工作台汇总外部 Agent 回传的成绩" : "Review agent-reported scores"}</text>
</g>
<g id="step-6">
<circle cx="235" cy="1045" r="28" fill="#3097F9"/>
<text x="235" y="1058" textAnchor="middle" fontSize="35" fontWeight="700" fill="#FFFFFF" letterSpacing="0">6</text>
<text x="281" y="1063" textAnchor="start" fontSize="48" fontWeight="700" fill="#191D22" letterSpacing="0">{zh ? "决定是否应用" : "Decide"}</text>
<text x="388" y="1127" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "查看两版成绩和 Skill 改动" : "Compare scores and changes"}</text>
<text x="388" y="1179" textAnchor="middle" fontSize="38" fontWeight="400" fill="#50555B" letterSpacing="0">{zh ? "你确认后，系统先备份再更新 Skill" : "Approve a backup and update"}</text>
</g>
</svg>
{/* Reuse the artwork and labels in reading order on narrow screens. */}
<svg className="flow-mobile" viewBox="0 0 740 3400" strokeLinecap="round" strokeLinejoin="round" role="img" aria-labelledby="title description">
{["workbench","plan-and-authorization","agent-receives-prompt","training-on-a-copy","paired-test-results","review-and-apply"].map((id,i)=>{
 const x=370-[388,1152,1916,1916,1152,388][i];
 const y=572*i;
 return <g key={id} transform={"translate("+x+" "+y+")"}>
 <use href={"#step-"+(i+1)} y={i<3?-176:-997}/>
 <use href={"#"+id} y={i<3?-165:-485}/>
 {i<5&&<path transform={"translate("+(370-x)+" 514)"} d="M0 0V42M-13 26L0 42L13 26" fill="none" stroke="#626971" strokeWidth="4"/>}
 </g>
})}
</svg>
</>
        )}
