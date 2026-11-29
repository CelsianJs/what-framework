export const FORM_GUARD = "javascript:throw new Error('React form unexpectedly submitted.')";
// Capture the action owner while the server attributes still describe the
// submission. A submitter with its own action is excluded from FormData.
export const CAPTURE = `(function(){
  var d=document;
  if(d.$$whatForms)return;
  d.$$whatForms=[];
  addEventListener("submit",function(e){
    if(e.defaultPrevented)return;
    var form=e.target,button=e.submitter,override=button&&button.hasAttribute("formaction");
    var owner=override?button:form;
    if(owner.getAttribute(override?"formaction":"action")!==${JSON.stringify(FORM_GUARD)})return;
    e.preventDefault();
    var submitter=override?null:button,data;
    try{data=new FormData(form,submitter)}
    catch(x){data=new FormData(form);if(submitter&&submitter.name)data.append(submitter.name,submitter.value)}
    d.$$whatForms.push(form,owner,data);
  });
})()`;
