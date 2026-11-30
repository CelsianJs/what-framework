import { Tabs, TabList, Tab, TabPanel } from 'react-tabs';

export default function Fixture() {
  return (
    <Tabs>
      <TabList>
        <Tab>First tab</Tab>
        <Tab>Second tab</Tab>
      </TabList>
      <TabPanel><p>First panel</p></TabPanel>
      <TabPanel><p>Second panel</p></TabPanel>
    </Tabs>
  );
}
