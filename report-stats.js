(function(target) {
    const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
    const keyOf = row => String(row.userId ?? row.user_id ?? row.twitchUserId ?? row.twitch_user_id ?? row.displayName ?? 'unknown');
    function rankRows(rows) {
        const sorted = rows.map(row => ({ ...row, key: keyOf(row), score: number(row.score ?? row.points ?? 0), displayName: row.displayName ?? row.display_name ?? row.twitchUserId ?? row.twitch_user_id ?? 'Sin nombre' }))
            .sort((a,b) => b.score-a.score || a.displayName.localeCompare(b.displayName,'es') || a.key.localeCompare(b.key));
        const leader = sorted[0]?.score ?? 0;
        let rank = 0;
        return sorted.map((row, index) => {
            if (index === 0 || row.score !== sorted[index - 1].score) rank = index + 1;
            return { ...row, rank, gap: leader - row.score };
        });
    }
    function summarizeRun(detail) {
        const events=detail.events || [], answers=detail.answers || [], rounds=[...(detail.rounds || [])].sort((a,b)=>a.position-b.position);
        const aliases=new Map();
        for(const event of events) if(event.kind==='identity-merged') aliases.set(String(event.payload.fromUserId),String(event.payload.toUserId));
        const canonical = id => { let value=String(id);const seen=new Set();while(aliases.has(value)&&!seen.has(value)){seen.add(value);value=aliases.get(value);}return value; };
        const adjustments=new Map();
        for(const event of events) if(['round-annulled','round-restored'].includes(event.kind)) adjustments.set(event.round_id,{annulled:event.kind==='round-annulled',reason:event.payload.reason,at:event.event_at,eventId:event.id});
        const closed=new Set(events.filter(event=>event.kind==='round-end').map(event=>event.round_id));
        const people=new Map(), twitchIds=new Map();
        for(const answer of answers){const id=canonical(answer.user_id);let person=people.get(id);if(!person){person={userId:id,twitchUserId:answer.twitch_user_id,displayName:answer.display_name,twitchIds:[]};people.set(id,person);}person.displayName=answer.display_name;person.twitchUserId=answer.twitch_user_id;if(!person.twitchIds.includes(answer.twitch_user_id))person.twitchIds.push(answer.twitch_user_id);twitchIds.set(answer.twitch_user_id,id);}
        const createTotals = () => new Map([...people].map(([id,person])=>[id,{...person,score:0,correct:0,incorrect:0,roundsAnswered:0,elapsedTotalMs:0,bestRound:null}]));
        const original=createTotals(), adjusted=createTotals();let previous=new Map();
        const roundSummaries=rounds.map(round=>{
            const recorded=answers.filter(answer=>answer.round_id===round.id), votes=[0,0,0,0];
            const endEvent=events.filter(event=>event.kind==='round-end'&&event.round_id===round.id).slice(-1)[0];
            const recordedResult=endEvent?.payload?.roundResults;
            let counted;
            if(Array.isArray(recordedResult)){
                // The round-end snapshot is authoritative after identity merges. Keep all raw
                // accepted answers for audit, but do not double-count identities merged mid-round.
                counted=recordedResult.map(result=>{
                    const id=canonical(result.userId);
                    const candidates=recorded.filter(answer=>canonical(answer.user_id)===id);
                    const answer=[...candidates].reverse().find(answer=>number(answer.score)===number(result.points??result.score)&&(!result.twitchUserId||answer.twitch_user_id===result.twitchUserId))||candidates[candidates.length-1];
                    return {...answer,user_id:id,score:number(result.points??result.score),display_name:result.displayName||answer?.display_name,is_correct:answer?.is_correct??Boolean(result.correct??number(result.points)>0)};
                });
            }else{
                counted=[...new Map(recorded.map(answer=>[canonical(answer.user_id),answer])).values()];
            }
            const ranked=rankRows(counted.map(answer=>{const id=canonical(answer.user_id);if(Number.isInteger(answer.selected_option))votes[answer.selected_option]=(votes[answer.selected_option]||0)+1;return {...people.get(id),score:number(answer.score),correct:answer.is_correct?1:0,incorrect:answer.is_correct?0:1,roundsAnswered:1,elapsedMs:answer.elapsed_ms==null?null:number(answer.elapsed_ms),answerText:answer.answer_text??null,selectedOption:answer.selected_option,driftMs:answer.drift_ms==null?null:number(answer.drift_ms),receivedAt:answer.received_at};}));
            if(endEvent?.payload?.optionVoteCounts)for(let index=0;index<4;index++)votes[index]=number(endEvent.payload.optionVoteCounts[index]);

            const completed=Boolean(round.closed_at)||closed.has(round.id), adjustment=adjustments.get(round.id),annulled=adjustment?.annulled || false;
            if(completed)for(const row of ranked){for(const [totals,enabled] of [[original,true],[adjusted,!annulled]]){if(!enabled)continue;const total=totals.get(row.userId);total.score+=row.score;total.correct+=row.correct;total.incorrect+=row.incorrect;total.roundsAnswered++;total.elapsedTotalMs+=row.elapsedMs;total.bestRound=total.bestRound===null?row.score:Math.max(total.bestRound,row.score);}}
            const cumulative=rankRows([...adjusted.values()]).map(row=>({...row,positionDelta:previous.has(row.key)?previous.get(row.key)-row.rank:null}));
            previous=new Map(cumulative.map(row=>[row.key,row.rank]));
            const presented=new Set(events.filter(event=>event.kind==='question-presented'&&event.round_id===round.id).map(event=>twitchIds.get(event.payload.twitchUserId)||'t:'+event.payload.twitchUserId));
            const respondents=new Set(ranked.map(row=>row.userId));
            return {...round,completed,annulled,adjustment,votes,responseCount:counted.length,rawResponseCount:recorded.length,knownUnanswered:presented.size?[...presented].filter(id=>!respondents.has(id)).length:null,ranking:ranked,cumulative,originalCumulative:rankRows([...original.values()])};
        });
        const overallOriginal=rankRows([...original.values()]),overallAdjusted=rankRows([...adjusted.values()]);
        return {overallOriginal,overallAdjusted,rounds:roundSummaries,adjustments:[...adjustments.values()],participantCount:people.size,completedRounds:roundSummaries.filter(round=>round.completed).length,
            winner:roundSummaries.some(round=>round.completed)?overallAdjusted.filter(row=>row.rank===1).map(row=>row.displayName).join(' / '):'',
            participants:[...people.values()].map(person=>({...person,journey:roundSummaries.map(round=>{const row=round.ranking.find(row=>row.userId===person.userId),total=round.cumulative.find(row=>row.userId===person.userId);return {roundId:round.id,position:round.position,question:round.question_text,revision:round.question_revision,annulled:round.annulled,answer:row?.answerText??null,elapsedMs:row?.elapsedMs??null,points:row?.score??null,countedPoints:round.completed&&!round.annulled?(row?.score??0):0,rank:total?.rank??null,total:total?.score??0,positionDelta:total?.positionDelta??null};})}))};
    }
    function csv(headers,rows){const cell=value=>'"'+String(value??'').replace(/"/g,'""')+'"';return '\ufeff'+[headers,...rows].map(row=>row.map(value=>cell(typeof value==='string'&&/^[=+@-]/.test(value)?"'"+value:value)).join(',')).join('\r\n');}
    const api={rankRows,summarizeRun,csv,keyOf};target.quizResults=api;if(typeof module!=='undefined')module.exports=api;
})(globalThis);
