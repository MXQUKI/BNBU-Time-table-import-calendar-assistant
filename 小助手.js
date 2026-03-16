// ==UserScript==
// @name         BNBU 一键导出课表至日历 
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  在 BNBU MIS 首页或课表页提取课表并导出为 ICS 日历订阅文件，支持合并连堂课、自定义开学与结课日期。
// @match        https://mis.bnbu.edu.cn/mis/student/tts/timetable.do
// @match        https://mis.uic.edu.cn/mis/student/tts/timetable.do
// @grant        none
// ==/UserScript==

(function() {
    'use strict';

    // ============================================
    //  1. 基础配置与工具函数
    // ============================================

    const weekMap = {
        "Mon": 0, "Tue": 1, "Wed": 2, "Thu": 3,
        "Fri": 4, "Sat": 5, "Sun": 6
    };

    /**
     * 将网页中抓取到的单一时间字符串解析为结构化对象
     * @param {string} timeStr 例："Wed 10:00-11:50"
     * @param {string} roomStr 教室位置
     * @param {string} courseName 课程名称
     * @param {string} teacher 授课老师
     */
    function parseTimeStr(timeStr, roomStr, courseName, teacher) {
        let parts = timeStr.trim().split(" ");
        if (parts.length < 2) return null;

        let dayOfWeek = weekMap[parts[0]];
        if (dayOfWeek === undefined) return null;
        
        let timeRange = parts[1].split("-");
        if (timeRange.length < 2) return null;

        // 补齐小时位，确保 6 位数时间格式。例如 "9:00" -> "090000"
        let startFormat = timeRange[0].padStart(5, '0');
        let endFormat = timeRange[1].padStart(5, '0');

        return {
            courseName,
            teacher,
            dayOffset: dayOfWeek,
            startTime: startFormat.replace(":", "") + "00",
            endTime: endFormat.replace(":", "") + "00",
            location: roomStr.trim()
        };
    }

    // ============================================
    //  2. 页面抓取与数据处理
    // ============================================

    /**
     * 从目标 DOM 中提取表格底部的排课详细信息
     * @param {Document} doc 要解析的 HTML Document 对象
     */
    function extractCoursesFromDoc(doc) {
        const events = [];
        const trs = doc.querySelectorAll(".tablestyle-2 tbody tr");
        if (!trs || trs.length === 0) return events;

        for (let i = 0; i < trs.length; i++) {
            const tds = trs[i].querySelectorAll("td");
            // 根据 MIS 系统的结构，有效数据行有 8 列 td
            if (tds.length < 8) continue;

            const code = (tds[1].innerText || tds[1].textContent || "").trim();
            const name = (tds[2].innerText || tds[2].textContent || "").trim();
            const teacher = (tds[3].innerText || tds[3].textContent || "").trim();
            
            const timeHTML = tds[4].innerHTML;
            const roomHTML = tds[5].innerHTML;

            // 应对一个课程一周内在不同时段、不同教室上多次的情况
            const timeParts = timeHTML.split(/<br\s*\/?>/i).map(s => s.replace(/(<([^>]+)>)/gi, "").trim()).filter(s => s);
            const roomParts = roomHTML.split(/<br\s*\/?>/i).map(s => s.replace(/(<([^>]+)>)/gi, "").trim()).filter(s => s);

            for (let j = 0; j < timeParts.length; j++) {
                let timeStr = timeParts[j];
                let roomStr = roomParts[j] || roomParts[0] || "未知";
                
                let evt = parseTimeStr(timeStr, roomStr, name, teacher);
                if (evt) {
                    events.push(evt);
                }
            }
        }
        return mergeConsecutiveCourses(events);
    }

    /**
     * 合并名称相同、地点相同且时间连续（间隔<=10分钟）的连堂课
     * 以免日历上显示太多随碎片的课程块
     */
    function mergeConsecutiveCourses(events) {
        if (events.length === 0) return events;
        
        // 按照 "课程名称 -> 星期几 -> 开始时间" 的优先级进行排序
        events.sort((a, b) => {
            if (a.courseName !== b.courseName) return a.courseName.localeCompare(b.courseName);
            if (a.dayOffset !== b.dayOffset) return a.dayOffset - b.dayOffset;
            return a.startTime.localeCompare(b.startTime);
        });

        const mergedEvents = [];
        let current = events[0];

        for (let i = 1; i < events.length; i++) {
            const next = events[i];

            // 必须是同一天、同一门课、同一个教室才能触发合并
            if (current.courseName === next.courseName &&
                current.dayOffset === next.dayOffset &&
                current.location === next.location) {
                
                // 将字符串格式的 HHMMSS 转成分钟数，用来计算课程间隔
                const currentEndMin = parseInt(current.endTime.substring(0,2)) * 60 + parseInt(current.endTime.substring(2,4));
                const nextStartMin = parseInt(next.startTime.substring(0,2)) * 60 + parseInt(next.startTime.substring(2,4));
                
                // 间隔时间是否小于等于 10 分钟 (典型的课间休息时间)
                if (nextStartMin - currentEndMin >= 0 && nextStartMin - currentEndMin <= 10) {
                    // 合并它们：仅保留当前课程，将结束时间拉长到下一节课的结束时间即可
                    current.endTime = next.endTime;
                    continue; 
                }
            }
            
            // 如果检查不符合合并条件，将其固化并推入数组，将新元素作为下一个周期的判断桩
            mergedEvents.push(current);
            current = next;
        }
        
        mergedEvents.push(current);
        return mergedEvents;
    }

    // ============================================
    //  3. ICS 日历文件生成
    // ============================================

    /**
     * 生成符合 iCalendar (RFC 5545) 标准的文本内容
     * @param {Array} events 解析好的课程结构体列表
     * @param {string|Date} baseDate 开学第一天
     * @param {string|Date} untilBoundaryDate 结课日期(周期的终点)
     */
    function createICS(events, baseDate, untilBoundaryDate) {
        let icsContent = "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//BNBU Timetable//CN\nCALSCALE:GREGORIAN\n";
        
        // 生成循环结束时间 (UNTIL)，必须按 iCal 规范化为 UTC 零时区时间。
        let uDate = new Date(untilBoundaryDate);
        uDate.setHours(23, 59, 59);
        let untilUTCStr = uDate.getUTCFullYear().toString() +
                          (uDate.getUTCMonth() + 1).toString().padStart(2, '0') +
                          uDate.getUTCDate().toString().padStart(2, '0') + "T" +
                          uDate.getUTCHours().toString().padStart(2, '0') +
                          uDate.getUTCMinutes().toString().padStart(2, '0') +
                          uDate.getUTCSeconds().toString().padStart(2, '0') + "Z";
        
        // 为了防止前端不同系统的时区误差影响日期计算，
        // 我们将其字符串化后再结合 `yyyy/mm/dd` 的本地时区方式重新建立 Date 对象。
        let startParts = typeof baseDate === "string" ? baseDate.split("-") : [baseDate.getFullYear(), baseDate.getMonth() + 1, baseDate.getDate()];
        let localBaseDateStr = startParts[0] + '/' + startParts[1] + '/' + startParts[2];
        const userSelectedDate = new Date(localBaseDateStr + " 00:00:00");
        
        // 算出开学那一周的“周一”是什么时候（作为课程加减天数的原点坐标）
        // getDay() 返回 0-6，0 是周日
        let dayOfWeek = userSelectedDate.getDay();
        let daysToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
        
        const mondayOfFirstWeek = new Date(userSelectedDate);
        mondayOfFirstWeek.setDate(userSelectedDate.getDate() + daysToMonday);

        events.forEach((evt, idx) => {
            // 先计算按周一排出来的该课日期
            let courseDate = new Date(mondayOfFirstWeek);
            courseDate.setDate(mondayOfFirstWeek.getDate() + evt.dayOffset);
            
            // 如果计算出来该课本周的日期比设定的“开学其实日期”还要早
            // 说明该课在开学前，所以这门课此周不发生，首次发生应该顺延到“下周”。
            if (courseDate < userSelectedDate) {
                courseDate.setDate(courseDate.getDate() + 7);
            }
            
            // 组装格式化为 YYYYMMDD
            let dateStr = courseDate.getFullYear().toString() +
                          (courseDate.getMonth() + 1).toString().padStart(2, '0') +
                          courseDate.getDate().toString().padStart(2, '0');

            // 写入单次事件及其循环规则 (RRULE)
            icsContent += "BEGIN:VEVENT\n";
            icsContent += `UID:bnbu_course_${idx}_${Date.now()}\n`;
            icsContent += `DTSTAMP:${dateStr}T000000\n`;
            icsContent += `DTSTART;TZID=Asia/Shanghai:${dateStr}T${evt.startTime}\n`;
            icsContent += `DTEND;TZID=Asia/Shanghai:${dateStr}T${evt.endTime}\n`;
            icsContent += `RRULE:FREQ=WEEKLY;UNTIL=${untilUTCStr}\n`;
            icsContent += `SUMMARY:${evt.courseName}\n`;
            icsContent += `LOCATION:${evt.location}\n`;
            icsContent += `DESCRIPTION:Teacher: ${evt.teacher}\n`;
            icsContent += "END:VEVENT\n";
        });
        
        icsContent += "END:VCALENDAR";
        return icsContent;
    }

    /**
     * 将生成的 ICS 文本写入 Blob 并触发浏览器自动下载
     */
    function downloadICS(content, startStr, endStr) {
        const blob = new Blob([content], { type: 'text/calendar;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        
        // 根据选定的开始、结束日期动态生成下载文件名
        let safeStart = startStr ? startStr.replace(/\//g, "-") : "start";
        let safeEnd = endStr ? endStr.replace(/\//g, "-") : "end";
        a.download = "bnbu_timetable_" + safeStart + "_to_" + safeEnd + ".ics";
        
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    // ============================================
    //  4. 用户界面 (UI) 与 交互逻辑
    // ============================================

    /**
     * 构建并呼出核对数据的模态确认框
     * @param {Array} events 抓取的课程数据
     */
    function showPreviewModal(events) {
        // 创建遮罩层
        const overlay = document.createElement("div");
        overlay.style.position = "fixed";
        overlay.style.top = "0";
        overlay.style.left = "0";
        overlay.style.width = "100%";
        overlay.style.height = "100%";
        overlay.style.backgroundColor = "rgba(0, 0, 0, 0.5)";
        overlay.style.zIndex = "999999";
        overlay.style.display = "flex";
        overlay.style.justifyContent = "center";
        overlay.style.alignItems = "center";

        // 创建弹窗主体
        const modal = document.createElement("div");
        modal.style.backgroundColor = "white";
        modal.style.padding = "20px";
        modal.style.borderRadius = "8px";
        modal.style.width = "80%";
        modal.style.maxWidth = "600px";
        modal.style.maxHeight = "80vh";
        modal.style.overflowY = "auto";
        modal.style.boxShadow = "0 4px 12px rgba(0,0,0,0.15)";
        modal.style.fontFamily = "sans-serif";

        // 标题
        const title = document.createElement("h2");
        title.innerHTML = `📚 课表预览 (共发现 ${events.length} 个上课时段)`;
        title.style.marginTop = "0";
        title.style.borderBottom = "1px solid #eee";
        title.style.paddingBottom = "10px";
        title.style.color = "#333";
        modal.appendChild(title);

        // 课程列表容器
        const listDiv = document.createElement("div");
        listDiv.style.margin = "15px 0";
        
        // 周几的映射表用于显示
        const weekNames = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

        events.forEach(evt => {
            const item = document.createElement("div");
            item.style.backgroundColor = "#f9f9f9";
            item.style.borderLeft = "4px solid #4caf50";
            item.style.padding = "10px";
            item.style.margin = "8px 0";
            item.style.borderRadius = "4px";
            
            const timeFormatted = `${evt.startTime.substring(0,2)}:${evt.startTime.substring(2,4)} - ${evt.endTime.substring(0,2)}:${evt.endTime.substring(2,4)}`;
            
            item.innerHTML = `
                <div style="font-weight: bold; color: #222; font-size: 16px;">${evt.courseName}</div>
                <div style="color: #666; font-size: 14px; margin-top: 4px;">
                    🗓️ ${weekNames[evt.dayOffset]} &nbsp;|&nbsp; ⏰ ${timeFormatted} &nbsp;|&nbsp; 📍 ${evt.location} &nbsp;|&nbsp; 👨‍🏫 ${evt.teacher}
                </div>
            `;
            listDiv.appendChild(item);
        });
        
        modal.appendChild(listDiv);

        // 时间配置容器 (用户交互选日期)
        const configDiv = document.createElement("div");
        configDiv.style.backgroundColor = "#f0f8ff";
        configDiv.style.padding = "15px";
        configDiv.style.borderRadius = "8px";
        configDiv.style.marginBottom = "15px";
        
        // 预设学期的默认参考起止时间，方便使用者减少修改
        let defaultStart = "2026-02-16";
        let defaultEnd = "2026-06-01"; 

        configDiv.innerHTML = `
            <div style="font-weight: bold; margin-bottom: 10px; color: #333;">📅 导出时间设置 (自动生成循环事件)</div>
            <div style="display: flex; flex-direction: column; gap: 8px;">
                <div style="display: flex; align-items: center; justify-content: space-between;">
                    <label style="font-size: 14px; color: #555;">开学日期：</label>
                    <input type="date" id="ics-start-date" value="${defaultStart}" style="padding: 4px; border: 1px solid #ccc; border-radius: 4px; font-family: inherit;"/>
                </div>
                <div style="display: flex; align-items: center; justify-content: space-between;">
                    <label style="font-size: 14px; color: #555;">结课日期：</label>
                    <input type="date" id="ics-end-date" value="${defaultEnd}" style="padding: 4px; border: 1px solid #ccc; border-radius: 4px; font-family: inherit;"/>
                </div>
                <div id="ics-week-info" style="font-size: 13px; color: #e91e63; margin-top: 5px; text-align: right; font-weight: bold;">计算中...</div>
            </div>
        `;
        modal.appendChild(configDiv);
        
        // 动态计算日期周差值用以反馈给用户
        const startDateInput = configDiv.querySelector("#ics-start-date");
        const endDateInput = configDiv.querySelector("#ics-end-date");
        const weekInfo = configDiv.querySelector("#ics-week-info");
        
        const updateWeeks = () => {
            const startD = new Date(startDateInput.value);
            const endD = new Date(endDateInput.value);
            if (startD && endD && endD > startD) {
                const diffTime = Math.abs(endD - startD);
                const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
                const diffWeeks = Math.ceil(diffDays / 7);
                weekInfo.innerText = "共计约 " + diffWeeks + " 周";
            } else {
                weekInfo.innerText = "⚠️ 结束日期必须晚于开始日期";
            }
        };
        startDateInput.addEventListener('change', updateWeeks);
        endDateInput.addEventListener('change', updateWeeks);
        updateWeeks(); 

        // 按钮组
        const btnGroup = document.createElement("div");
        btnGroup.style.display = "flex";
        btnGroup.style.justifyContent = "center";
        btnGroup.style.gap = "15px";

        // (1) 取消按钮
        const cancelBtn = document.createElement("button");
        cancelBtn.innerText = "✖ 取消";
        cancelBtn.style.padding = "8px 20px";
        cancelBtn.style.border = "1px solid #ccc";
        cancelBtn.style.backgroundColor = "#fff";
        cancelBtn.style.borderRadius = "4px";
        cancelBtn.style.cursor = "pointer";
        cancelBtn.onclick = () => {
            document.body.removeChild(overlay);
        };

        // (2) 确认下载按钮
        const downloadBtn = document.createElement("button");
        downloadBtn.innerText = "⬇️ 确认无误，下载 ICS 日历";
        downloadBtn.style.padding = "8px 20px";
        downloadBtn.style.border = "none";
        downloadBtn.style.backgroundColor = "#4caf50";
        downloadBtn.style.color = "white";
        downloadBtn.style.borderRadius = "4px";
        downloadBtn.style.cursor = "pointer";
        downloadBtn.style.fontWeight = "bold";
        downloadBtn.onclick = () => {
            const startDStr = startDateInput.value;
            const endDStr = endDateInput.value;
            if (!startDStr || !endDStr) {
                alert("请选择有效的开始和结束日期！");
                return;
            }
            
            // 解决跨时区问题 (如 new Date("YYYY-MM-DD") 受零时区影响导致少一天) 
            const startD = new Date(startDStr.replace(/-/g, "/") + " 00:00:00");
            const endD = new Date(endDStr.replace(/-/g, "/") + " 23:59:59");

            if (endD <= startD) {
                alert("结束日期必须晚于开始日期！");
                return;
            }
            const ics = createICS(events, startDStr, endD);
            downloadICS(ics, startDStr, endDStr);
            document.body.removeChild(overlay); // 执行完毕后关闭弹窗
        };

        btnGroup.appendChild(cancelBtn);
        btnGroup.appendChild(downloadBtn);
        modal.appendChild(btnGroup);

        overlay.appendChild(modal);
        document.body.appendChild(overlay);
    }

    /**
     * 若不在课表页，则静默发起 fetch 拉取系统内部的排课接口，再进行解析
     */
    async function fetchTimetableAndExport() {
        try {
            // 通过接口直接拉取 timetable_min.do
            const response = await fetch('https://mis.bnbu.edu.cn/mis/student/tts/timetable_min.do', {
                credentials: 'include' // 必须附带身份验证信 (JSESSIONID)
            });
            if (!response.ok) {
                throw new Error("无法拉取到课表页面，可能是未登录？");
            }
            
            const htmlText = await response.text();
            const parser = new DOMParser();
            const doc = parser.parseFromString(htmlText, 'text/html');
            
            const events = extractCoursesFromDoc(doc);
            if (events.length === 0) {
                alert("拉取成功，但未能解析到课程数据！可能是目标网页结构改变或未登录。");
                return;
            }
            
            showPreviewModal(events);
            
        } catch(error) {
            alert("抓取课表失败：" + error.message);
        }
    }

    /**
     * 初始注入脚本时，在页面右下角添加触发按钮
     */
    function initUI() {
        const btn = document.createElement("button");
        btn.innerHTML = "📅 一键获取并导出课表 (ICS)";
        btn.style.position = "fixed";
        btn.style.bottom = "20px";
        btn.style.right = "20px";
        btn.style.padding = "10px 15px";
        btn.style.backgroundColor = "#4caf50";
        btn.style.color = "white";
        btn.style.border = "none";
        btn.style.borderRadius = "5px";
        btn.style.cursor = "pointer";
        btn.style.zIndex = "2147483647"; // Max z-index，保证置顶
        btn.style.boxShadow = "0 4px 6px rgba(0,0,0,0.2)";
        btn.style.fontWeight = "bold";

        btn.onclick = () => {
            // 无论在哪都优先尝试使用当前页面的 DOM 去抓取
            const events = extractCoursesFromDoc(document);
            if (events.length > 0) {
                showPreviewModal(events);
            } else {
                // 当前页面内未发现课表，发起静默获取
                btn.innerHTML = "⏳ 正在拉取课表...";
                btn.disabled = true;
                btn.style.backgroundColor = "#888"; // 变灰防止连续误触
                
                fetchTimetableAndExport().finally(() => {
                    // 读取结束后恢复按键原状
                    btn.innerHTML = "📅 一键获取并导出课表 (ICS)";
                    btn.disabled = false;
                    btn.style.backgroundColor = "#4caf50";
                });
            }
        };

        document.body.appendChild(btn);
    }

    // 确保按钮在各类框架的不同页面加载状态下都能成功挂载
    if (document.readyState === 'loading') {
        window.addEventListener('DOMContentLoaded', initUI);
    } else {
        initUI();
    }

})();