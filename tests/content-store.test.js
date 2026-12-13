const test=require('node:test');const assert=require('node:assert/strict');
const {validateQuestion,validateQuiz}=require('../content-store');
const {optionOrder}=require('../game-history');
test('question validation trims input and rejects blank/duplicate options and an invalid correct answer',()=>{
 assert.equal(validateQuestion({text:' Q ',options:[' A ','B','C','D'],correctOption:0}).text,'Q');
 for(const body of [{text:' ',options:['A','B','C','D'],correctOption:0},{text:'Q',options:['A',' a ','C','D'],correctOption:0},{text:'Q',options:['A','B','C','D'],correctOption:4}])assert.throws(()=>validateQuestion(body));
});
test('quiz validation preserves visible order and rejects repeated questions or invalid duration',()=>{
 const q=validateQuiz({name:' Quiz ',questions:[{question_id:2,time_limit:5},{question_id:1,time_limit:30}]});
 assert.equal(q.name,'Quiz');assert.deepEqual(q.questions.map(q=>q.question_id),[2,1]);assert.equal(q.questions[1].display_order,1);
 assert.throws(()=>validateQuiz({name:'Q',questions:[{question_id:1,time_limit:1}]}));
 assert.throws(()=>validateQuiz({name:'Q',questions:[{question_id:1,time_limit:10},{question_id:1,time_limit:10}]}));
});
test('only a full permutation of the four original options can be replayed',()=>{
 assert.deepEqual(optionOrder([3,1,0,2]),[3,1,0,2]);assert.equal(optionOrder([0,0,2,3]),null);assert.equal(optionOrder([0,1,2,9]),null);
});
